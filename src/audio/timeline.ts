import { aacDurationMs, parseAacConfig, toAdts, type AacConfig } from "./aac.ts";

export const SAMPLE_RATE = 16_000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;
/** Selisih waktu yang masih dianggap audio menyambung; juga batas drift maksimum. */
const MAX_DRIFT_MS = 250;

export interface TimedFragment {
  /** Waktu mulai menurut producer (epoch ms). */
  startMs: number;
  codecPrivate: Uint8Array;
  frames: Uint8Array[];
}

export interface AudioRun {
  startMs: number;
  endMs: number;
  config: AacConfig;
  frames: Uint8Array[];
}

/**
 * Menyambung fragment yang berurutan menjadi satu run. Run baru dimulai ketika waktu
 * fragment menyimpang dari durasi audio yang sudah terkumpul, misalnya saat stream jeda.
 */
export function groupRuns(fragments: TimedFragment[]): AudioRun[] {
  const runs: AudioRun[] = [];
  for (const fragment of fragments.toSorted((a, b) => a.startMs - b.startMs)) {
    if (fragment.frames.length === 0) continue;
    const config = parseAacConfig(fragment.codecPrivate);
    const last = runs.at(-1);
    if (
      last &&
      Math.abs(fragment.startMs - last.endMs) <= MAX_DRIFT_MS &&
      Bun.deepEquals(last.config, config)
    ) {
      last.frames.push(...fragment.frames);
      last.endMs = last.startMs + aacDurationMs(last.frames.length, config);
    } else {
      runs.push({
        startMs: fragment.startMs,
        endMs: fragment.startMs + aacDurationMs(fragment.frames.length, config),
        config,
        frames: [...fragment.frames],
      });
    }
  }
  return runs;
}

async function ffmpeg(args: string[], stdin?: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const proc = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", ...args], {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`ffmpeg gagal (${exitCode}): ${stderr.trim()}`);
  return stdout;
}

function wavHeader(dataBytes: number) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** Menulis WAV mono 16 kHz sepanjang [baseMs, endMs]; bagian tanpa audio diisi hening. */
export async function writeTrack(runs: AudioRun[], baseMs: number, endMs: number, path: string) {
  const pcm = new Uint8Array(Math.ceil((endMs - baseMs) * SAMPLES_PER_MS) * 2);
  for (const run of runs) {
    const decoded = await ffmpeg(
      ["-f", "aac", "-i", "pipe:0", "-ar", String(SAMPLE_RATE), "-ac", "1", "-f", "s16le", "pipe:1"],
      toAdts(run.frames, run.config),
    );
    const offset = Math.round((run.startMs - baseMs) * SAMPLES_PER_MS) * 2;
    pcm.set(decoded.subarray(0, pcm.length - offset), offset);
  }
  await Bun.write(path, new Blob([wavHeader(pcm.length), pcm]));
}

/** Menggabungkan beberapa WAV mono menjadi satu WAV dengan satu channel per file. */
export async function writeMultichannel(tracks: string[], path: string) {
  const filter = tracks.length > 1 ? ["-filter_complex", `amerge=inputs=${tracks.length}`] : [];
  await ffmpeg(["-y", ...tracks.flatMap((t) => ["-i", t]), ...filter, "-c:a", "pcm_s16le", path]);
}
