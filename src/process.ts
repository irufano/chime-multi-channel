import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { groupRuns, writeMultichannel, writeTrack, type TimedFragment } from "./audio/timeline.ts";
import { listPoolStreams, readMeetingFragments } from "./aws/kvs.ts";
import { transcribeWav } from "./aws/transcribe.ts";
import { DATA_DIR, getMeeting, listAttendees, setResult } from "./db.ts";
import { formatTranscript, toUtterances, type Utterance } from "./transcript.ts";

/** Toleransi selisih jam lokal dengan jam server AWS. */
const CLOCK_SKEW_MS = 60_000;

export interface MeetingResult {
  meetingId: string;
  /** Awal rekaman (epoch ms); detik 0 untuk semua timestamp di bawah. */
  startedAt: number;
  channels: { channel: number; name: string; externalUserId: string; attendeeId: string; file: string }[];
  /** Peserta yang join tetapi tidak punya audio di KVS. */
  withoutAudio: string[];
  utterances: Utterance[];
}

export const resultPath = (meetingId: string) => join(DATA_DIR, meetingId, "transcript.json");

async function build(meetingId: string): Promise<void> {
  const meeting = getMeeting(meetingId);
  if (!meeting?.recording_started_at) throw new Error(`Meeting ${meetingId} tidak ada atau belum pernah direkam`);

  const from = new Date(meeting.recording_started_at - CLOCK_SKEW_MS);
  const to = new Date((meeting.ended_at ?? Date.now()) + CLOCK_SKEW_MS);
  const byAttendee = new Map<string, TimedFragment[]>();
  for (const stream of await listPoolStreams()) {
    for (const [attendeeId, fragments] of await readMeetingFragments(stream.arn, meetingId, from, to)) {
      byAttendee.set(attendeeId, [...(byAttendee.get(attendeeId) ?? []), ...fragments]);
    }
  }

  const attendees = listAttendees(meetingId);
  const speakers = attendees
    .map((attendee) => ({ attendee, runs: groupRuns(byAttendee.get(attendee.attendee_id) ?? []) }))
    .filter(({ runs }) => runs.length > 0);
  if (speakers.length === 0) throw new Error("Tidak ada audio peserta di KVS untuk meeting ini");

  // Semua track memakai awal dan akhir yang sama supaya channel-nya sejajar.
  const runs = speakers.flatMap((speaker) => speaker.runs);
  const base = runs.reduce((min, run) => Math.min(min, run.startMs), Infinity);
  const end = runs.reduce((max, run) => Math.max(max, run.endMs), 0);

  const dir = join(DATA_DIR, meetingId);
  await mkdir(dir, { recursive: true });
  const channels: MeetingResult["channels"] = [];
  for (const [channel, { attendee, runs }] of speakers.entries()) {
    const file = `${attendee.external_user_id}.wav`;
    await writeTrack(runs, base, end, join(dir, file));
    channels.push({
      channel,
      name: attendee.name,
      externalUserId: attendee.external_user_id,
      attendeeId: attendee.attendee_id,
      file,
    });
  }
  await writeMultichannel(channels.map((c) => join(dir, c.file)), join(dir, "multichannel.wav"));

  const perUser = await Promise.all(
    channels.map(async (c) =>
      toUtterances(await transcribeWav(join(dir, c.file), c.externalUserId), {
        name: c.name,
        externalUserId: c.externalUserId,
      }),
    ),
  );
  const utterances = perUser.flat().sort((a, b) => a.start - b.start);

  const result: MeetingResult = {
    meetingId,
    startedAt: base,
    channels,
    withoutAudio: attendees
      .filter((a) => !channels.some((c) => c.attendeeId === a.attendee_id))
      .map((a) => a.name),
    utterances,
  };
  await Bun.write(join(dir, "transcript.txt"), formatTranscript(utterances));
  await Bun.write(resultPath(meetingId), JSON.stringify(result, null, 2));
}

/** Memproses rekaman dan mencatat hasilnya. Aman dijalankan ulang selama data KVS masih ada. */
export async function processMeeting(meetingId: string): Promise<void> {
  try {
    await build(meetingId);
    setResult(meetingId, "done");
  } catch (error) {
    setResult(meetingId, "failed", (error as Error).message);
    throw error;
  }
}
