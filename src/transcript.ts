/** Bagian dari output JSON Amazon Transcribe yang dipakai di sini. */
export interface TranscribeItem {
  type: "pronunciation" | "punctuation";
  start_time?: string;
  end_time?: string;
  alternatives: { content: string }[];
}

export interface Utterance {
  name: string;
  externalUserId: string;
  /** Detik sejak awal rekaman. */
  start: number;
  end: number;
  text: string;
}

/** Jeda bicara yang memisahkan satu ucapan dari ucapan berikutnya. */
const PAUSE_SECONDS = 0.8;

export function toUtterances(
  items: TranscribeItem[],
  speaker: Pick<Utterance, "name" | "externalUserId">,
): Utterance[] {
  const utterances: Utterance[] = [];
  for (const item of items) {
    const content = item.alternatives[0]?.content ?? "";
    const last = utterances.at(-1);
    if (item.type === "punctuation") {
      if (last) last.text += content;
      continue;
    }
    const start = Number(item.start_time);
    const end = Number(item.end_time);
    if (last && start - last.end <= PAUSE_SECONDS) {
      last.text += ` ${content}`;
      last.end = end;
    } else {
      utterances.push({ ...speaker, start, end, text: content });
    }
  }
  return utterances;
}

const clock = (seconds: number) => {
  const total = Math.floor(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
};

export const formatTranscript = (utterances: Utterance[]) =>
  utterances.map((u) => `[${clock(u.start)}] ${u.name}: ${u.text}\n`).join("");
