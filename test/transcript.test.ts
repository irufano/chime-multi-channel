import { expect, test } from "bun:test";
import { formatTranscript, toUtterances, type TranscribeItem } from "../src/transcript.ts";

const word = (content: string, start: number, end: number): TranscribeItem => ({
  type: "pronunciation",
  start_time: String(start),
  end_time: String(end),
  alternatives: [{ content }],
});
const mark = (content: string): TranscribeItem => ({ type: "punctuation", alternatives: [{ content }] });

test("memecah ucapan pada jeda dan menyisipkan user lain sesuai waktu", () => {
  const budi = toUtterances(
    [word("Selamat", 1, 1.4), word("pagi", 1.5, 1.9), mark("."), word("Baik", 65, 65.4), mark(".")],
    { name: "Budi", externalUserId: "u1" },
  );
  const sari = toUtterances([word("Pagi", 3, 3.5), mark(".")], { name: "Sari", externalUserId: "u2" });
  const merged = [...budi, ...sari].sort((a, b) => a.start - b.start);
  expect(formatTranscript(merged)).toBe(
    "[00:00:01] Budi: Selamat pagi.\n[00:00:03] Sari: Pagi.\n[00:01:05] Budi: Baik.\n",
  );
});

test("user tanpa ucapan menghasilkan transkrip kosong", () => {
  expect(toUtterances([], { name: "Budi", externalUserId: "u1" })).toEqual([]);
});
