import {
  ConsoleLogger,
  DefaultDeviceController,
  DefaultMeetingSession,
  LogLevel,
  MeetingSessionConfiguration,
} from "amazon-chime-sdk-js";
import type { MeetingStatus } from "../src/db.ts";
import type { MeetingResult } from "../src/process.ts";
import { formatTranscript } from "../src/transcript.ts";

interface MeetingView {
  status: MeetingStatus;
  error: string | null;
  recordingStartedAt: number | null;
  attendees: { externalUserId: string; name: string }[];
  result: MeetingResult | null;
}

/** Satu jalur suara di layar. Sampel terakhir digambar paling kanan. */
interface Lane {
  state: HTMLElement;
  canvas: HTMLCanvasElement;
  level: number;
  muted: boolean;
  samples: { level: number; recorded: boolean }[];
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const STATUS: Record<MeetingStatus, { title: string; detail: string }> = {
  open: { title: "Belum direkam", detail: "Suara tidak disimpan sampai ada peserta yang mulai merekam." },
  recording: { title: "Merekam", detail: "Setiap peserta direkam di jalurnya sendiri." },
  processing: {
    title: "Menyusun transkrip",
    detail: "Halaman ini diperbarui otomatis. Anda boleh menutupnya selama server tetap berjalan.",
  },
  done: { title: "Transkrip siap", detail: "" },
  failed: { title: "Transkrip gagal dibuat", detail: "" },
  ended: { title: "Meeting selesai", detail: "Meeting ini tidak direkam, jadi tidak ada transkrip." },
};
const POLL_MS = 3000;
const SAMPLE_MS = 100;
const MAX_SAMPLES = 400;
const BAR_WIDTH = 3;
const BAR_STEP = 5;

let meetingId = new URLSearchParams(location.search).get("m");
let session: DefaultMeetingSession | undefined;
let releaseInput = () => {};
let selfId: string | undefined;
let latest: MeetingView | undefined;
const present = new Set<string>();
const lanes = new Map<string, Lane>();
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const errors = { action: "", connection: "", network: "" };
function setError(source: keyof typeof errors, message: string) {
  errors[source] = message;
  const text = errors.action || errors.connection || errors.network;
  // Hanya diubah bila berbeda, supaya pembaca layar tidak mengulang pesan setiap polling.
  if ($("error").textContent !== text) $("error").textContent = text;
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** Warna mengikuti urutan bergabung, sehingga sama saat meeting dan di transkrip. */
const trackColor = (index: number) => {
  const hue = [250, 150, 75, 310, 195, 110, 280, 50, 345, 220][index % 10];
  return `light-dark(oklch(0.58 0.14 ${hue}), oklch(0.76 0.13 ${hue}))`;
};

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/meetings${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body && JSON.stringify(body),
  }).catch(() => {
    throw new Error("Server tidak merespons. Pastikan `bun run dev` masih berjalan.");
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/** Menjalankan aksi tombol: dinonaktifkan selama berjalan, error ditampilkan di halaman. */
async function run(button: HTMLButtonElement, busyLabel: string, action: () => Promise<void>) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  setError("action", "");
  try {
    await action();
  } catch (error) {
    setError("action", (error as Error).message);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function copy(button: HTMLButtonElement, text: string) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    setError("action", "Browser menolak akses clipboard. Pilih teksnya lalu salin manual.");
    return;
  }
  button.disabled = true;
  button.textContent = $("announce").textContent = "Tersalin";
  setTimeout(() => {
    button.disabled = false;
    button.textContent = label;
    $("announce").textContent = "";
  }, 1500);
}

type AudioInput = { stream: MediaStream; release: () => void };

async function microphoneInput(): Promise<AudioInput> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    return { stream, release: () => stream.getTracks().forEach((track) => track.stop()) };
  } catch (error) {
    const { name, message } = error as DOMException;
    if (name === "NotAllowedError") {
      throw new Error("Akses mikrofon ditolak. Izinkan mikrofon untuk halaman ini di browser, lalu coba lagi.");
    }
    if (name === "NotFoundError") {
      throw new Error("Mikrofon tidak ditemukan. Sambungkan mikrofon atau pakai file audio.");
    }
    throw new Error(`Mikrofon tidak bisa dipakai: ${message}`);
  }
}

/**
 * File audio menjadi "mikrofon", supaya satu orang bisa menyimulasikan beberapa peserta.
 * Suaranya juga keluar di speaker, karena Chime tidak memutar balik suara peserta ke dirinya sendiri.
 */
async function fileInput(file: File): Promise<AudioInput> {
  const context = new AudioContext();
  const player = new Audio(URL.createObjectURL(file));
  const release = () => {
    player.pause();
    URL.revokeObjectURL(player.src);
    void context.close();
  };
  try {
    await new Promise((resolve, reject) => {
      player.onloadedmetadata = resolve;
      player.onerror = reject;
    });
  } catch {
    release();
    throw new Error("File ini tidak bisa dibaca sebagai audio. Coba file WAV atau MP3.");
  }

  const source = context.createMediaElementSource(player);
  const meeting = context.createMediaStreamDestination();
  source.connect(meeting);
  source.connect(context.destination);

  const play = $<HTMLButtonElement>("play");
  play.hidden = false;
  play.onclick = () => {
    if (!player.paused) return player.pause();
    void context.resume();
    player.play().catch((error: DOMException) => {
      // AbortError: dijeda sebelum sempat mulai.
      if (error.name !== "AbortError") setError("action", `File tidak bisa diputar: ${error.message}`);
    });
  };
  player.onplay = () => (play.textContent = "Jeda file");
  // Event pause juga muncul saat file habis; memutar lagi mulai dari awal.
  player.onpause = () => (play.textContent = player.ended ? "Putar file" : "Lanjutkan file");
  return { stream: meeting.stream, release };
}

const selectedSource = () => document.querySelector<HTMLInputElement>('[name="source"]:checked')!.value;

async function joinMeeting() {
  const useFile = selectedSource() === "file";
  const file = $<HTMLInputElement>("file").files?.[0];
  if (useFile && !file) throw new Error("Pilih file audio dulu.");

  // Sumber suara disiapkan dulu: bila izin mic ditolak, tidak ada meeting yang terlanjur dibuat.
  const input = useFile ? await fileInput(file!) : await microphoneInput();
  releaseInput = input.release;
  try {
    await connect(input.stream);
  } catch (error) {
    releaseInput();
    throw error;
  }

  $("join").hidden = true;
  $<HTMLInputElement>("link").value = location.href;
  sampleLanes();
  await poll();
  $("status").focus();
}

async function connect(input: MediaStream) {
  const name = $<HTMLInputElement>("name").value.trim();
  const { meeting, attendee } = await api<{
    meeting: { MeetingId: string };
    attendee: { ExternalUserId: string };
  }>(meetingId ? `/${encodeURIComponent(meetingId)}/attendees` : "", { name });
  meetingId = meeting.MeetingId;
  selfId = attendee.ExternalUserId;
  const url = new URL(location.href);
  url.searchParams.set("m", meetingId);
  history.replaceState(null, "", url);
  // Setelah muat ulang, nama yang sama membawa peserta kembali ke jalurnya.
  sessionStorage.setItem(`name:${meetingId}`, name);

  const logger = new ConsoleLogger("chime", LogLevel.WARN);
  const joining = new DefaultMeetingSession(
    new MeetingSessionConfiguration(meeting, attendee),
    logger,
    new DefaultDeviceController(logger),
  );
  const { audioVideo } = joining;
  audioVideo.addObserver({
    audioVideoDidStartConnecting: (reconnecting) => {
      if (reconnecting) setError("connection", "Sambungan audio terganggu. Menyambungkan ulang…");
    },
    audioVideoDidStart: () => setError("connection", ""),
    audioVideoDidStop: () => {
      if (!session) return;
      setError("connection", "Sambungan audio terputus. Muat ulang halaman, lalu gabung dengan nama yang sama.");
      void refresh();
    },
  });
  audioVideo.realtimeSubscribeToAttendeeIdPresence((attendeeId, isPresent, externalUserId) => {
    if (!externalUserId) return;
    audioVideo.realtimeUnsubscribeFromVolumeIndicator(attendeeId);
    if (isPresent) {
      present.add(externalUserId);
      audioVideo.realtimeSubscribeToVolumeIndicator(attendeeId, (_id, volume, muted) => {
        const lane = lanes.get(externalUserId);
        if (!lane) return;
        // null berarti nilainya tidak berubah.
        if (volume !== null) lane.level = volume;
        if (muted !== null) lane.muted = muted;
        renderLaneState(externalUserId, lane);
      });
    } else {
      present.delete(externalUserId);
    }
    void refresh();
  });
  await audioVideo.bindAudioElement($<HTMLAudioElement>("audio"));
  await audioVideo.startAudioInput(input);
  session = joining;
  audioVideo.start();
}

function leave() {
  const ending = session;
  if (!ending) return;
  // Dikosongkan lebih dulu supaya audioVideoDidStop tidak dianggap putus sambungan.
  session = undefined;
  ending.audioVideo.stop();
  void ending.audioVideo.stopAudioInput();
  releaseInput();
  setError("connection", "");
  const dialog = $<HTMLDialogElement>("confirm");
  if (dialog.open) dialog.close("cancel");
}

async function refresh() {
  if (!meetingId) return;
  try {
    latest = await api<MeetingView>(`/${encodeURIComponent(meetingId)}`);
  } catch (error) {
    setError("network", (error as Error).message);
    return;
  }
  setError("network", "");
  render(latest);
}

/** Status "failed" tetap dipantau karena meeting bisa diproses ulang dari terminal. */
async function poll() {
  await refresh();
  if (latest?.status !== "done" && latest?.status !== "ended") setTimeout(() => void poll(), POLL_MS);
}

function render(view: MeetingView) {
  const { status } = view;
  const live = status === "open" || status === "recording";
  if (!live) leave();

  const { title, detail } = STATUS[status];
  $("room").hidden = false;
  $("room").dataset.status = status;
  if ($("status").textContent !== title) $("status").textContent = $("announce").textContent = title;
  $("status-detail").textContent =
    status === "done" && view.result ? summary(view.result) : status === "failed" ? view.error : detail;
  document.title = `${title} · Riset multi-channel Chime`;

  $("live").hidden = !live;
  $("record").hidden = status !== "open";
  $("timer").hidden = status !== "recording";
  $("retry").hidden = status !== "failed";
  $<HTMLInputElement>("retry-command").value = `bun run process ${meetingId}`;
  $("new-meeting").hidden = live || status === "processing";
  $("confirm-detail").textContent =
    status === "recording"
      ? "Rekaman berhenti dan transkrip langsung disusun. Meeting ini tidak bisa dibuka lagi."
      : "Meeting ini belum direkam, jadi tidak akan ada transkrip. Meeting tidak bisa dibuka lagi.";

  if (live) renderLanes(view);
  $("result").hidden = !view.result;
  if (view.result) renderResult(view, view.result);
}

/** Kolom kiri sebuah jalur: warna, nama, dan keterangan. */
function nameCell(name: string, text: string) {
  const cell = document.createElement("div");
  const label = document.createElement("strong");
  const state = document.createElement("span");
  cell.className = "who";
  label.textContent = name;
  state.textContent = text;
  cell.append(label, state);
  return { cell, state };
}

function renderLanes({ attendees }: MeetingView) {
  attendees.forEach(({ externalUserId, name }, index) => {
    let lane = lanes.get(externalUserId);
    if (!lane) {
      const item = document.createElement("li");
      const canvas = document.createElement("canvas");
      const { cell, state } = nameCell(externalUserId === selfId ? `${name} (Anda)` : name, "");
      item.style.setProperty("--track", trackColor(index));
      canvas.ariaHidden = "true";
      item.append(cell, canvas);
      $("lanes").append(item);
      lane = { state, canvas, level: 0, muted: false, samples: [] };
      lanes.set(externalUserId, lane);
    }
    renderLaneState(externalUserId, lane);
  });
}

function renderLaneState(externalUserId: string, lane: Lane) {
  const connected = present.has(externalUserId);
  if (!connected) lane.level = 0;
  const text = !connected ? "Tidak terhubung" : lane.muted ? "Mic mati" : "Terhubung";
  if (lane.state.textContent !== text) lane.state.textContent = text;
}

function sampleLanes() {
  const timer = setInterval(() => {
    if (!session) return clearInterval(timer);
    const startedAt = latest?.status === "recording" ? latest.recordingStartedAt : null;
    if (startedAt) $("timer").textContent = clock(Math.max(0, Date.now() - startedAt) / 1000);
    for (const [externalUserId, lane] of lanes) {
      const recorded = startedAt !== null && present.has(externalUserId);
      lane.samples.push({ level: lane.muted ? 0 : lane.level, recorded });
      if (lane.samples.length > MAX_SAMPLES) lane.samples.shift();
      draw(lane);
    }
  }, SAMPLE_MS);
}

/** Gelombang pudar berarti belum direkam, warna penuh berarti terekam. */
function draw({ canvas, samples }: Lane) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const context = canvas.getContext("2d")!;
  // Mengatur ukuran juga mengosongkan canvas.
  canvas.width = Math.round(width * devicePixelRatio);
  canvas.height = Math.round(height * devicePixelRatio);
  context.scale(devicePixelRatio, devicePixelRatio);
  context.fillStyle = getComputedStyle(canvas).color;

  if (reducedMotion.matches) {
    const { level, recorded } = samples.at(-1)!;
    context.globalAlpha = recorded ? 1 : 0.35;
    context.fillRect(0, height / 2 - 3, Math.max(2, level * width), 6);
    return;
  }
  for (let i = 1; i <= samples.length && i * BAR_STEP <= width; i++) {
    const { level, recorded } = samples[samples.length - i]!;
    const bar = Math.max(2, Math.min(1, level) * (height - 16));
    context.globalAlpha = recorded ? 1 : 0.35;
    context.fillRect(width - i * BAR_STEP, (height - bar) / 2, BAR_WIDTH, bar);
  }
}

function summary({ startedAt, channels }: MeetingResult) {
  const when = new Date(startedAt).toLocaleString("id-ID", { dateStyle: "long", timeStyle: "short" });
  return `${when}, ${channels.length} peserta terekam`;
}

function renderResult({ attendees }: MeetingView, { channels, withoutAudio, utterances }: MeetingResult) {
  const total = utterances.reduce((max, u) => Math.max(max, u.end), 0);
  const color = (externalUserId: string) =>
    trackColor(attendees.findIndex((a) => a.externalUserId === externalUserId));

  $("without-audio").hidden = withoutAudio.length === 0;
  $("without-audio").textContent = `Tidak ada audio dari ${withoutAudio.join(", ")}.`;
  $("no-speech").hidden = utterances.length > 0;
  $("copy-transcript").hidden = utterances.length === 0;
  $("copy-transcript").onclick = () => void copy($("copy-transcript"), formatTranscript(utterances));

  $("timeline").replaceChildren(
    ...channels.map(({ externalUserId, name }) => {
      const own = utterances.filter((u) => u.externalUserId === externalUserId);
      const spoken = own.reduce((sum, u) => sum + u.end - u.start, 0);
      const item = document.createElement("li");
      const spans = document.createElement("div");
      item.style.setProperty("--track", color(externalUserId));
      spans.className = "spans";
      spans.ariaHidden = "true";
      for (const { start, end } of own) {
        const span = document.createElement("i");
        span.style.left = `${(start / total) * 100}%`;
        span.style.width = `${((end - start) / total) * 100}%`;
        spans.append(span);
      }
      item.append(nameCell(name, `Bicara ${clock(spoken)}`).cell, spans);
      return item;
    }),
  );

  $("transcript").replaceChildren(
    ...utterances.map(({ start, name, externalUserId, text }, i) => {
      const item = document.createElement("li");
      const time = document.createElement("time");
      const line = document.createElement("p");
      item.style.setProperty("--track", color(externalUserId));
      time.textContent = clock(start);
      line.textContent = text;
      item.append(time);
      // Nama hanya ditulis saat pembicara berganti.
      if (utterances[i - 1]?.externalUserId !== externalUserId) {
        const speaker = document.createElement("strong");
        speaker.textContent = name;
        item.append(speaker);
      }
      item.append(line);
      return item;
    }),
  );
}

for (const radio of document.querySelectorAll<HTMLInputElement>('[name="source"]')) {
  radio.onchange = () => {
    $("file-field").hidden = selectedSource() !== "file";
  };
}
$("join").onsubmit = (event) => {
  event.preventDefault();
  void run($("join-button"), "Menyambungkan…", joinMeeting);
};
$("mute").onclick = () => {
  if (!session) return;
  const { audioVideo } = session;
  if (audioVideo.realtimeIsLocalAudioMuted()) audioVideo.realtimeUnmuteLocalAudio();
  else audioVideo.realtimeMuteLocalAudio();
  $("mute").textContent = audioVideo.realtimeIsLocalAudioMuted() ? "Nyalakan mic" : "Matikan mic";
};
$("copy-link").onclick = () => void copy($("copy-link"), $<HTMLInputElement>("link").value);
$("copy-retry").onclick = () => void copy($("copy-retry"), $<HTMLInputElement>("retry-command").value);
$("record").onclick = () =>
  void run($("record"), "Memulai…", async () => {
    await api(`/${encodeURIComponent(meetingId!)}/recording`, {});
    await refresh();
  });
$("end").onclick = () => {
  const dialog = $<HTMLDialogElement>("confirm");
  dialog.returnValue = "cancel";
  dialog.showModal();
};
$("confirm").onclose = () => {
  if ($<HTMLDialogElement>("confirm").returnValue !== "end") return;
  void run($("end"), "Mengakhiri…", async () => {
    await api(`/${encodeURIComponent(meetingId!)}/end`, {});
    await refresh();
  });
};

if (meetingId) {
  $("join-title").textContent = $("join-button").textContent = "Gabung meeting";
  $<HTMLInputElement>("name").value = sessionStorage.getItem(`name:${meetingId}`) ?? "";
  try {
    const { status } = await api<MeetingView>(`/${encodeURIComponent(meetingId)}`);
    if (status === "recording") {
      $("join-note").textContent = "Meeting ini sedang direkam. Suara Anda ikut direkam dan ditranskrip oleh AWS.";
    } else if (status !== "open") {
      // Membuka link meeting yang sudah selesai langsung menampilkan hasilnya.
      $("join").hidden = true;
      await poll();
    }
  } catch (error) {
    setError("action", (error as Error).message);
  }
}
