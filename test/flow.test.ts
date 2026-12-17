/**
 * Menjalankan server asli terhadap AWS tiruan: dua user join, rekam, akhiri, transkrip.
 * Yang dibuktikan adalah alur dan pemetaan user, bukan perilaku AWS yang sebenarnya.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeetingResult } from "../src/process.ts";

const MEETING = "meeting-1";
const calls: { path: string; body: any }[] = [];
const objects = new Map<string, Uint8Array>();
const userIds = new Map<string, string>();
/** Nomor fragment -> isi MKV dan waktu producer. */
const fragments = new Map<string, { stream: string; mkv: Uint8Array; at: number }>();

let dir: string;
let aws: ReturnType<typeof Bun.serve>;
let app: Bun.Subprocess;
let base: string;

async function addFragment(
  number: string, stream: string, at: number, attendeeId: string | null, hz: number, meetingId = MEETING,
) {
  const owner = attendeeId === null ? {} : { meetingId, attendeeId };
  const tags = { AWS_KINESISVIDEO_FRAGMENT_NUMBER: number, ...owner };
  const proc = Bun.spawn(
    ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=2`,
      "-c:a", "aac", ...Object.entries(tags).flatMap(([k, v]) => ["-metadata", `${k}=${v}`]),
      "-live", "1", "-f", "matroska", "pipe:1"],
    { stdout: "pipe", stderr: "inherit" },
  );
  fragments.set(number, { stream, at, mkv: await new Response(proc.stdout).bytes() });
}

const word = (content: string, start: number) => ({
  type: "pronunciation", start_time: `${start}`, end_time: `${start + 0.4}`, alternatives: [{ content }],
});

async function fakeAws(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = decodeURIComponent(url.pathname);
  const target = req.headers.get("x-amz-target");

  if (path.startsWith("/bucket")) {
    const key = path.slice("/bucket/".length);
    if (req.method === "PUT") {
      objects.set(key, await req.bytes());
      return new Response();
    }
    if (req.method === "GET") return new Response(objects.get(key) as Uint8Array<ArrayBuffer>);
    for (const [, k] of (await req.text()).matchAll(/<Key>(.+?)<\/Key>/g)) objects.delete(k!);
    return new Response("<DeleteResult/>", { headers: { "content-type": "application/xml" } });
  }

  const body: any = await req.json().catch(() => ({}));
  calls.push({ path: target ?? `${req.method} ${path}`, body });

  if (target?.endsWith("StartTranscriptionJob")) {
    const audio = objects.get(body.Media.MediaFileUri.replace("s3://bucket/", ""))!;
    expect(new TextDecoder().decode(audio.subarray(0, 4))).toBe("RIFF");
    const isBudi = body.TranscriptionJobName.includes(userIds.get("att-1"));
    const items = isBudi ? [word("Halo", 0.2), word("Baik", 4.5)] : [word("Hai", 2.5)];
    objects.set(body.OutputKey, new TextEncoder().encode(JSON.stringify({ results: { items } })));
    return Response.json({});
  }
  if (target?.endsWith("GetTranscriptionJob")) {
    return Response.json({ TranscriptionJob: { TranscriptionJobStatus: "COMPLETED" } });
  }
  if (path === "/meetings") {
    return Response.json({ Meeting: { MeetingId: MEETING, MeetingArn: `arn:aws:chime:x:1:meeting/${MEETING}` } });
  }
  if (path === `/meetings/${MEETING}`) {
    return req.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ Meeting: { MeetingId: MEETING } });
  }
  if (path === `/meetings/${MEETING}/attendees`) {
    const AttendeeId = `att-${userIds.size + 1}`;
    userIds.set(AttendeeId, body.ExternalUserId);
    return Response.json({ Attendee: { AttendeeId, ExternalUserId: body.ExternalUserId, JoinToken: "t" } });
  }
  if (path.startsWith(`/meetings/${MEETING}/attendees/`)) {
    return Response.json({ Attendee: { AttendeeId: path.split("/").at(-1), JoinToken: "t" } });
  }
  if (path.startsWith("/media-pipeline-kinesis-video-stream-pools/")) {
    return Response.json({ KinesisVideoStreamPoolConfiguration: { PoolArn: "arn:pool", PoolStatus: "ACTIVE" } });
  }
  if (path === "/sdk-media-stream-pipelines") return Response.json({ MediaStreamPipeline: {} });
  if (path === "/listStreams") {
    const names = ["ChimeMediaPipelines-chime-research-a", "ChimeMediaPipelines-chime-research-b", "cctv"];
    return Response.json({ StreamInfoList: names.map((n) => ({ StreamName: n, StreamARN: n })) });
  }
  if (path === "/getDataEndpoint") return Response.json({ DataEndpoint: aws.url.origin });
  if (path === "/listFragments") {
    const own = [...fragments].filter(([, f]) => f.stream === body.StreamARN);
    return Response.json({
      Fragments: own.map(([FragmentNumber, f]) => ({
        FragmentNumber, ProducerTimestamp: f.at / 1000, FragmentLengthInMilliseconds: 2000,
      })),
    });
  }
  if (path === "/getMediaForFragmentList") {
    return new Response(Buffer.concat(body.Fragments.map((n: string) => fragments.get(n)!.mkv)));
  }
  return new Response(`tidak dikenal: ${req.method} ${path} ${target}`, { status: 400 });
}

const post = (path: string, body: object = {}) =>
  fetch(`${base}/api/meetings${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "chime-flow-"));
  aws = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fakeAws });
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = free.port;
  await free.stop(true);
  base = `http://127.0.0.1:${port}`;
  app = Bun.spawn(["bun", "src/server.ts"], {
    cwd: join(import.meta.dir, ".."),
    stdout: "ignore",
    stderr: "inherit",
    env: {
      PATH: Bun.env.PATH,
      AWS_ENDPOINT_URL: aws.url.origin,
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      AWS_REGION: "ap-southeast-1",
      KVS_POOL_NAME: "chime-research",
      LANGUAGE_CODE: "id-ID",
      S3_BUCKET: "bucket",
      DATA_DIR: dir,
      PORT: String(port),
    },
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) return;
    await Bun.sleep(100);
  }
  throw new Error("Server tidak menyala");
}, 20_000);

afterAll(async () => {
  app?.kill();
  await aws?.stop(true);
  await rm(dir, { recursive: true });
});

test("suara dan transkrip tiap user terpetakan ke nama yang benar", async () => {
  expect((await post("", { name: "Budi" })).status).toBe(200);
  expect((await post(`/${MEETING}/attendees`, { name: "Sari" })).status).toBe(200);
  // Rejoin memakai attendee yang sama, bukan channel baru.
  const rejoin = await (await post(`/${MEETING}/attendees`, { name: "Budi" })).json();
  expect(rejoin.attendee.AttendeeId).toBe("att-1");
  expect((await post(`/${MEETING}/attendees`, { name: "Diam" })).status).toBe(200);

  // Nama asli tidak boleh terkirim ke AWS.
  expect(JSON.stringify(calls)).not.toMatch(/Budi|Sari|Diam/);

  // Dua klik bersamaan hanya boleh membuat satu pipeline.
  const clicks = await Promise.all([post(`/${MEETING}/recording`), post(`/${MEETING}/recording`)]);
  expect(clicks.map((r) => r.status).sort()).toEqual([200, 409]);
  const pipelines = calls.filter((c) => c.path === "POST /sdk-media-stream-pipelines");
  expect(pipelines).toHaveLength(1);
  expect(pipelines[0]!.body.Sinks[0].MediaStreamType).toBe("IndividualAudio");

  const t0 = Date.now();
  const [a, b] = ["ChimeMediaPipelines-chime-research-a", "ChimeMediaPipelines-chime-research-b"] as const;
  await Promise.all([
    addFragment("101", a, t0, "att-1", 400),
    addFragment("102", a, t0 + 4000, "att-1", 400),
    addFragment("201", b, t0 + 2000, "att-2", 900),
    // Stream yang sama pernah dipakai meeting lain; audionya tidak boleh ikut.
    addFragment("202", b, t0 - 5000, "orang-lain", 100, "meeting-lain"),
    // Fragment penutup stream tidak membawa tag: milik Budi, milik meeting lain, dan tanpa pemilik.
    addFragment("103", a, t0 + 6000, null, 400),
    addFragment("203", b, t0 - 3000, null, 100),
    addFragment("200", b, t0 - 20_000, null, 100),
  ]);

  expect(await (await post(`/${MEETING}/end`)).json()).toEqual({ status: "processing" });
  let view: { status: string; error: string | null; result: MeetingResult | null };
  do {
    await Bun.sleep(500);
    view = await (await fetch(`${base}/api/meetings/${MEETING}`)).json();
  } while (view.status === "processing");

  expect(view.error).toBeNull();
  expect(view.result!.channels.map((c) => [c.channel, c.name])).toEqual([[0, "Budi"], [1, "Sari"]]);
  expect(view.result!.withoutAudio).toEqual(["Diam"]);
  expect(await Bun.file(join(dir, MEETING, "transcript.txt")).text()).toBe(
    "[00:00:00] Budi: Halo\n[00:00:02] Sari: Hai\n[00:00:04] Budi: Baik\n",
  );
  // 8 detik x 16 kHz x 2 byte x 2 channel: penutup Budi ikut, audio meeting lain tidak.
  const { size } = Bun.file(join(dir, MEETING, "multichannel.wav"));
  expect(size).toBeGreaterThan(8 * 16_000 * 2 * 2);
  expect(size).toBeLessThan(9 * 16_000 * 2 * 2);
  // Audio tidak tertinggal di S3.
  expect(objects.size).toBe(0);
}, 60_000);

test("menolak permintaan yang tidak valid", async () => {
  expect((await fetch(`${base}/api/meetings`, { method: "POST", body: '{"name":"x"}' })).status).toBe(415);
  expect((await post("", { name: "  " })).status).toBe(400);
  expect((await post("/tidak-ada/end")).status).toBe(404);
  expect((await post(`/${MEETING}/attendees`, { name: "Telat" })).status).toBe(409);
});
