import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMkvFragments } from "../src/audio/mkv.ts";
import { groupRuns, SAMPLE_RATE, writeMultichannel, writeTrack } from "../src/audio/timeline.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "chime-audio-"));
});
afterAll(() => rm(dir, { recursive: true }));

async function ffmpeg(args: string[]) {
  const proc = Bun.spawn(["ffmpeg", "-loglevel", "error", ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const bytes = await new Response(proc.stdout).bytes();
  expect(await proc.exited).toBe(0);
  return bytes;
}

/** Meniru satu fragment KVS: MKV live (ukuran unknown) berisi AAC dan tag peserta. */
const fragment = (hz: number, seconds: number, attendeeId = "x") =>
  ffmpeg([
    "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`,
    "-c:a", "aac", "-metadata", `attendeeId=${attendeeId}`, "-metadata", "meetingId=m-1",
    "-live", "1", "-f", "matroska", "pipe:1",
  ]);

async function timed(startMs: number, hz: number, seconds: number) {
  const { codecPrivate, frames } = parseMkvFragments(await fragment(hz, seconds))[0]!;
  return { startMs, codecPrivate, frames };
}

async function readChannels(path: string, channels: number) {
  const raw = await ffmpeg(["-i", path, "-f", "s16le", "pipe:1"]);
  const all = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
  return Array.from({ length: channels }, (_, c) => all.filter((_, i) => i % channels === c));
}

/** Frekuensi dari jumlah zero crossing, atau 0 bila hening. */
function frequency(samples: Int16Array, fromSec: number, toSec: number) {
  const part = samples.subarray(fromSec * SAMPLE_RATE, toSec * SAMPLE_RATE);
  if (part.every((s) => Math.abs(s) < 50)) return 0;
  let crossings = 0;
  for (let i = 1; i < part.length; i++) if (part[i - 1]! < 0 !== part[i]! < 0) crossings++;
  return crossings / 2 / (toSec - fromSec);
}

test("memisahkan deretan dokumen MKV dan membaca tag peserta", async () => {
  const [a, b] = await Promise.all([fragment(300, 1, "budi"), fragment(300, 1, "sari")]);
  const parsed = parseMkvFragments(Buffer.concat([a, b]));
  expect(parsed.map((f) => f.tags.attendeeid)).toEqual(["budi", "sari"]);
  expect(parsed.map((f) => f.tags.meetingid)).toEqual(["m-1", "m-1"]);
  expect(parsed[0]!.codecId).toBe("A_AAC");
  expect(parsed[0]!.frames.length).toBeGreaterThan(40);
});

test("menolak data terpotong, bukan mengembalikan audio yang tidak lengkap", async () => {
  const bytes = await fragment(300, 1);
  expect(() => parseMkvFragments(bytes.subarray(0, bytes.length >> 1))).toThrow("terpotong");
  expect(() => parseMkvFragments(new TextEncoder().encode("bukan mkv sama sekali"))).toThrow();
});

test("menempatkan suara tiap user di channel dan waktunya sendiri", async () => {
  const base = 1_700_000_000_000;
  // Budi bicara di 0-2 dtk lalu 5-6 dtk; Sari di 3-5 dtk. Urutan sengaja diacak.
  const budi = groupRuns([await timed(base + 5000, 400, 1), await timed(base, 400, 2)]);
  const sari = groupRuns([await timed(base + 3000, 900, 2)]);
  expect(budi).toHaveLength(2);

  const paths = [join(dir, "budi.wav"), join(dir, "sari.wav")];
  await writeTrack(budi, base, base + 6100, paths[0]!);
  await writeTrack(sari, base, base + 6100, paths[1]!);
  const multi = join(dir, "multi.wav");
  await writeMultichannel(paths, multi);

  const [ch0, ch1] = await readChannels(multi, 2);
  expect(ch0!.length).toBe(6.1 * SAMPLE_RATE);
  expect(frequency(ch0!, 0.5, 1.5)).toBeCloseTo(400, -1);
  expect(frequency(ch0!, 2.5, 4.5)).toBe(0);
  expect(frequency(ch0!, 5.25, 5.75)).toBeCloseTo(400, -1);
  expect(frequency(ch1!, 0.5, 2.5)).toBe(0);
  expect(frequency(ch1!, 3.5, 4.5)).toBeCloseTo(900, -1);
});

test("celah kecil antar fragment tidak menumpuk menjadi drift", async () => {
  const one = await timed(0, 300, 1);
  // 60 fragment ~1 detik dengan celah ~80 ms: tanpa koreksi, drift mencapai ~5 detik.
  const runs = groupRuns(Array.from({ length: 60 }, (_, i) => ({ ...one, startMs: i * 1100 })));
  expect(runs.at(-1)!.endMs).toBeGreaterThan(59 * 1100 + 1000 - 250);
  expect(runs.at(-1)!.endMs).toBeLessThan(59 * 1100 + 1000 + 250);
});

test("mendukung 10 channel", async () => {
  const track = join(dir, "track.wav");
  await writeTrack(groupRuns([await timed(0, 500, 1)]), 0, 1000, track);
  const multi = join(dir, "ten.wav");
  await writeMultichannel(Array(10).fill(track), multi);
  for (const channel of await readChannels(multi, 10)) {
    expect(frequency(channel, 0.25, 0.75)).toBeCloseTo(500, -1);
  }
});
