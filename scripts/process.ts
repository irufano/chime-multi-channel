import { processMeeting } from "../src/process.ts";

const meetingId = Bun.argv[2];
if (!meetingId) {
  console.error("Pemakaian: bun run process <meetingId>");
  process.exit(1);
}
await processMeeting(meetingId);
console.log(`Selesai: data/${meetingId}/`);
