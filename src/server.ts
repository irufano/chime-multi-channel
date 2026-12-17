import type { BunRequest } from "bun";
import page from "../web/index.html";
import {
  createAttendee,
  createMeeting,
  deleteMeeting,
  fetchAttendee,
  fetchMeeting,
  MAX_ATTENDEES,
  startIndividualAudioPipeline,
} from "./aws/chime.ts";
import { config } from "./config.ts";
import {
  getMeeting,
  insertAttendee,
  insertMeeting,
  listAttendees,
  markEnded,
  markRecordingStarted,
  moveStatus,
} from "./db.ts";
import { processMeeting, resultPath, type MeetingResult } from "./process.ts";

/** Memberi waktu fragment terakhir tersimpan di KVS setelah meeting dihapus. */
const KVS_FLUSH_MS = 15_000;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Wajib JSON: halaman di origin lain tidak bisa mengirim content-type ini tanpa preflight,
 * sehingga tidak dapat memicu pembuatan resource AWS lewat browser Anda.
 */
async function readJson(req: Request): Promise<Record<string, unknown>> {
  if (!req.headers.get("content-type")?.startsWith("application/json")) {
    throw new HttpError(415, "Content-Type harus application/json");
  }
  const body = await req.json().catch(() => null);
  if (typeof body !== "object" || body === null) throw new HttpError(400, "Body JSON tidak valid");
  return body as Record<string, unknown>;
}

async function readName(req: Request): Promise<string> {
  const { name } = await readJson(req);
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length < 1 || trimmed.length > 50) throw new HttpError(400, "Nama harus 1-50 karakter");
  return trimmed;
}

function requireMeeting(id: string) {
  const meeting = getMeeting(id);
  if (!meeting) throw new HttpError(404, "Meeting tidak ditemukan");
  return meeting;
}

/** Nama yang sama berarti user yang sama, jadi rejoin tetap memakai channel yang sama. */
async function join(meetingId: string, name: string) {
  const attendees = listAttendees(meetingId);
  const existing = attendees.find((a) => a.name === name);
  if (existing) return fetchAttendee(meetingId, existing.attendee_id);
  if (attendees.length >= MAX_ATTENDEES) throw new HttpError(409, `Maksimal ${MAX_ATTENDEES} peserta`);

  // Nama asli hanya disimpan lokal; AWS cukup menerima ID acak.
  const externalUserId = `user-${crypto.randomUUID()}`;
  const attendee = await createAttendee(meetingId, externalUserId);
  insertAttendee({
    attendee_id: attendee.AttendeeId!,
    meeting_id: meetingId,
    external_user_id: externalUserId,
    name,
  });
  return attendee;
}

type MeetingRequest = BunRequest<"/api/meetings/:id">;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: config.port,
  idleTimeout: 60,
  routes: {
    "/": page,
    "/api/meetings": {
      POST: async (req) => {
        const name = await readName(req);
        const meeting = await createMeeting();
        insertMeeting(meeting.MeetingId!, meeting.MeetingArn!);
        return Response.json({ meeting, attendee: await join(meeting.MeetingId!, name) });
      },
    },
    "/api/meetings/:id": {
      GET: async (req: MeetingRequest) => {
        const { id, status, error, recording_started_at: recordingStartedAt } = requireMeeting(req.params.id);
        const result: MeetingResult | null = status === "done" ? await Bun.file(resultPath(id)).json() : null;
        const attendees = listAttendees(id).map((a) => ({ externalUserId: a.external_user_id, name: a.name }));
        return Response.json({ id, status, error, recordingStartedAt, attendees, result });
      },
    },
    "/api/meetings/:id/attendees": {
      POST: async (req) => {
        const name = await readName(req);
        const { id, status } = requireMeeting(req.params.id);
        if (status !== "open" && status !== "recording") throw new HttpError(409, "Meeting sudah selesai");
        const meeting = await fetchMeeting(id);
        return Response.json({ meeting, attendee: await join(id, name) });
      },
    },
    "/api/meetings/:id/recording": {
      POST: async (req) => {
        await readJson(req);
        const { id, arn } = requireMeeting(req.params.id);
        if (!moveStatus(id, "open", "recording")) throw new HttpError(409, "Rekaman sudah berjalan atau meeting selesai");
        markRecordingStarted(id);
        try {
          await startIndividualAudioPipeline(id, arn);
        } catch (error) {
          moveStatus(id, "recording", "open");
          throw error;
        }
        return Response.json({ status: "recording" });
      },
    },
    "/api/meetings/:id/end": {
      POST: async (req) => {
        await readJson(req);
        const { id } = requireMeeting(req.params.id);
        await deleteMeeting(id);
        if (moveStatus(id, "recording", "processing")) {
          markEnded(id);
          void Bun.sleep(KVS_FLUSH_MS)
            .then(() => processMeeting(id))
            .catch((error) => console.error(`Gagal memproses ${id}:`, error));
        } else if (moveStatus(id, "open", "ended")) {
          markEnded(id);
        }
        return Response.json({ status: requireMeeting(id).status });
      },
    },
  },
  error(error) {
    if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status });
    console.error(error);
    return Response.json({ error: `${error.name}: ${error.message}` }, { status: 500 });
  },
});

console.log(`Buka http://localhost:${server.port}`);
