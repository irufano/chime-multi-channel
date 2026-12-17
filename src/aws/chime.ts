import {
  ChimeSDKMediaPipelinesClient,
  CreateMediaStreamPipelineCommand,
  GetMediaPipelineKinesisVideoStreamPoolCommand,
} from "@aws-sdk/client-chime-sdk-media-pipelines";
import {
  ChimeSDKMeetingsClient,
  CreateAttendeeCommand,
  CreateMeetingCommand,
  DeleteMeetingCommand,
  GetAttendeeCommand,
  GetMeetingCommand,
} from "@aws-sdk/client-chime-sdk-meetings";
import { config } from "../config.ts";

/** Batas ReservedStreamCapacity untuk IndividualAudio. */
export const MAX_ATTENDEES = 10;

const meetings = new ChimeSDKMeetingsClient({ region: config.region });
export const pipelines = new ChimeSDKMediaPipelinesClient({ region: config.region });

export async function createMeeting() {
  const token = crypto.randomUUID();
  const { Meeting } = await meetings.send(
    new CreateMeetingCommand({
      ClientRequestToken: token,
      ExternalMeetingId: token,
      MediaRegion: config.region,
    }),
  );
  return Meeting!;
}

export async function fetchMeeting(meetingId: string) {
  const { Meeting } = await meetings.send(new GetMeetingCommand({ MeetingId: meetingId }));
  return Meeting!;
}

export async function createAttendee(meetingId: string, externalUserId: string) {
  const { Attendee } = await meetings.send(
    new CreateAttendeeCommand({ MeetingId: meetingId, ExternalUserId: externalUserId }),
  );
  return Attendee!;
}

export async function fetchAttendee(meetingId: string, attendeeId: string) {
  const { Attendee } = await meetings.send(
    new GetAttendeeCommand({ MeetingId: meetingId, AttendeeId: attendeeId }),
  );
  return Attendee!;
}

/** Menghapus meeting juga menghentikan pipeline-nya. Aman bila meeting sudah berakhir sendiri. */
export async function deleteMeeting(meetingId: string) {
  try {
    await meetings.send(new DeleteMeetingCommand({ MeetingId: meetingId }));
  } catch (error) {
    if ((error as Error).name !== "NotFoundException") throw error;
  }
}

export async function getPool() {
  const { KinesisVideoStreamPoolConfiguration } = await pipelines.send(
    new GetMediaPipelineKinesisVideoStreamPoolCommand({ Identifier: config.poolName }),
  );
  return KinesisVideoStreamPoolConfiguration!;
}

/** Mengirim audio setiap peserta ke stream KVS masing-masing. */
export async function startIndividualAudioPipeline(meetingId: string, meetingArn: string) {
  const pool = await getPool();
  await pipelines.send(
    new CreateMediaStreamPipelineCommand({
      ClientRequestToken: meetingId,
      Sources: [{ SourceType: "ChimeSdkMeeting", SourceArn: meetingArn }],
      Sinks: [
        {
          SinkType: "KinesisVideoStreamPool",
          SinkArn: pool.PoolArn,
          MediaStreamType: "IndividualAudio",
          ReservedStreamCapacity: MAX_ATTENDEES,
        },
      ],
    }),
  );
}
