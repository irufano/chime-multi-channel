import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const DATA_DIR = Bun.env.DATA_DIR ?? join(import.meta.dir, "..", "data");
mkdirSync(DATA_DIR, { recursive: true });

/**
 * open       meeting berjalan, belum direkam
 * recording  pipeline IndividualAudio aktif
 * processing meeting selesai, audio sedang diproses
 * done / failed  hasil pemrosesan
 * ended      meeting selesai tanpa pernah direkam
 */
export type MeetingStatus = "open" | "recording" | "processing" | "done" | "failed" | "ended";

export interface MeetingRow {
  id: string;
  arn: string;
  status: MeetingStatus;
  error: string | null;
  recording_started_at: number | null;
  ended_at: number | null;
}

export interface AttendeeRow {
  attendee_id: string;
  meeting_id: string;
  external_user_id: string;
  name: string;
}

const db = new Database(join(DATA_DIR, "research.sqlite"), { strict: true });
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 5000");
db.run(`CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  arn TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  error TEXT,
  recording_started_at INTEGER,
  ended_at INTEGER
)`);
db.run(`CREATE TABLE IF NOT EXISTS attendees (
  attendee_id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id),
  external_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE (meeting_id, name)
)`);

export const insertMeeting = (id: string, arn: string) =>
  db.query("INSERT INTO meetings (id, arn) VALUES (?, ?)").run(id, arn);

export const getMeeting = (id: string) =>
  db.query<MeetingRow, [string]>("SELECT * FROM meetings WHERE id = ?").get(id);

export const insertAttendee = (row: AttendeeRow) =>
  db
    .query("INSERT INTO attendees (attendee_id, meeting_id, external_user_id, name) VALUES (?, ?, ?, ?)")
    .run(row.attendee_id, row.meeting_id, row.external_user_id, row.name);

/** Urutan join; urutan ini juga menjadi urutan channel. */
export const listAttendees = (meetingId: string) =>
  db
    .query<AttendeeRow, [string]>("SELECT * FROM attendees WHERE meeting_id = ? ORDER BY rowid")
    .all(meetingId);

/**
 * Pindah status secara atomik. Mengembalikan false bila status sudah berubah, misalnya
 * karena dua peserta menekan tombol yang sama bersamaan.
 */
export const moveStatus = (id: string, from: MeetingStatus, to: MeetingStatus) =>
  db.query("UPDATE meetings SET status = ?, error = NULL WHERE id = ? AND status = ?").run(to, id, from)
    .changes === 1;

export const setResult = (id: string, status: MeetingStatus, error: string | null = null) =>
  db.query("UPDATE meetings SET status = ?, error = ? WHERE id = ?").run(status, error, id);

export const markRecordingStarted = (id: string) =>
  db.query("UPDATE meetings SET recording_started_at = ? WHERE id = ?").run(Date.now(), id);

export const markEnded = (id: string) =>
  db.query("UPDATE meetings SET ended_at = ? WHERE id = ?").run(Date.now(), id);
