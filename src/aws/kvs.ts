import { GetDataEndpointCommand, KinesisVideoClient, paginateListStreams } from "@aws-sdk/client-kinesis-video";
import {
  GetMediaForFragmentListCommand,
  KinesisVideoArchivedMediaClient,
  paginateListFragments,
  type Fragment,
} from "@aws-sdk/client-kinesis-video-archived-media";
import { parseMkvFragments, type MkvFragment } from "../audio/mkv.ts";
import type { TimedFragment } from "../audio/timeline.ts";
import { config } from "../config.ts";

const FRAGMENTS_PER_REQUEST = 200;
/** Jeda maksimum agar fragment tanpa tag dianggap lanjutan fragment sebelumnya. */
const MAX_CONTINUATION_GAP_MS = 1000;

export const kvs = new KinesisVideoClient({ region: config.region });

/**
 * Stream milik pool. Dokumentasi menyebut nama pool sebagai prefix, sedangkan policy
 * service-linked role memakai prefix `ChimeMediaPipelines-`, jadi keduanya diterima.
 */
export async function listPoolStreams() {
  const prefixes = [config.poolName, `ChimeMediaPipelines-${config.poolName}`];
  const streams: { name: string; arn: string }[] = [];
  for await (const page of paginateListStreams({ client: kvs }, {})) {
    for (const { StreamName, StreamARN } of page.StreamInfoList ?? []) {
      if (prefixes.some((prefix) => StreamName!.startsWith(prefix))) {
        streams.push({ name: StreamName!, arn: StreamARN! });
      }
    }
  }
  return streams;
}

async function archivedMedia(streamArn: string, api: "LIST_FRAGMENTS" | "GET_MEDIA_FOR_FRAGMENT_LIST") {
  const { DataEndpoint } = await kvs.send(
    new GetDataEndpointCommand({ StreamARN: streamArn, APIName: api }),
  );
  return new KinesisVideoArchivedMediaClient({ region: config.region, endpoint: DataEndpoint });
}

/**
 * Membaca fragment satu meeting dari satu stream, dikelompokkan per attendee ID.
 * Stream di dalam pool dipakai ulang oleh meeting lain, jadi setiap fragment disaring
 * memakai tag `meetingId` yang ditulis Chime, bukan hanya berdasarkan waktu.
 *
 * Fragment terakhir saat stream ditutup ternyata tidak membawa tag. Pemiliknya diambil dari
 * fragment sebelumnya di stream yang sama, hanya bila waktunya menyambung.
 */
export async function readMeetingFragments(
  streamArn: string,
  meetingId: string,
  from: Date,
  to: Date,
): Promise<Map<string, TimedFragment[]>> {
  const listed = new Map<string, Fragment>();
  const pages = paginateListFragments(
    { client: await archivedMedia(streamArn, "LIST_FRAGMENTS"), pageSize: 1000 },
    {
      StreamARN: streamArn,
      FragmentSelector: {
        FragmentSelectorType: "SERVER_TIMESTAMP",
        TimestampRange: { StartTimestamp: from, EndTimestamp: to },
      },
    },
  );
  for await (const page of pages) {
    for (const fragment of page.Fragments ?? []) listed.set(fragment.FragmentNumber!, fragment);
  }

  const result = new Map<string, TimedFragment[]>();
  if (listed.size === 0) return result;

  const received: { startMs: number; endMs: number; media: MkvFragment }[] = [];
  const media = await archivedMedia(streamArn, "GET_MEDIA_FOR_FRAGMENT_LIST");
  const numbers = [...listed.keys()];
  for (let i = 0; i < numbers.length; i += FRAGMENTS_PER_REQUEST) {
    const batch = numbers.slice(i, i + FRAGMENTS_PER_REQUEST);
    const { Payload } = await media.send(
      new GetMediaForFragmentListCommand({ StreamARN: streamArn, Fragments: batch }),
    );
    const parsed = parseMkvFragments(await Payload!.transformToByteArray());

    const missing = new Set(batch);
    for (const fragment of parsed) {
      const { tags } = fragment;
      const failure = tags.aws_kinesisvideo_exception_error_code;
      if (failure) {
        throw new Error(`KVS gagal mengirim fragment: ${failure} ${tags.aws_kinesisvideo_exception_message ?? ""}`);
      }
      const number = tags.aws_kinesisvideo_fragment_number ?? "";
      const info = listed.get(number);
      if (!info) throw new Error(`KVS mengirim fragment yang tidak diminta: "${number}"`);
      missing.delete(number);
      const startMs = info.ProducerTimestamp!.getTime();
      received.push({ startMs, endMs: startMs + info.FragmentLengthInMilliseconds!, media: fragment });
    }
    if (missing.size > 0) throw new Error(`KVS tidak mengirim ${missing.size} dari ${batch.length} fragment`);
  }

  let previous: { meetingId: string; attendeeId: string; endMs: number } | undefined;
  for (const { startMs, endMs, media } of received.sort((a, b) => a.startMs - b.startMs)) {
    const { tags, codecId, codecPrivate, frames } = media;
    let owner: { meetingId: string; attendeeId: string };
    if (tags.meetingid && tags.attendeeid) {
      owner = { meetingId: tags.meetingid, attendeeId: tags.attendeeid };
    } else if (previous && Math.abs(startMs - previous.endMs) <= MAX_CONTINUATION_GAP_MS) {
      owner = previous;
    } else {
      console.warn(`Fragment ${tags.aws_kinesisvideo_fragment_number} dilewati: pemiliknya tidak diketahui`);
      continue;
    }
    previous = { meetingId: owner.meetingId, attendeeId: owner.attendeeId, endMs };
    if (owner.meetingId !== meetingId) continue;
    if (codecId !== "A_AAC") throw new Error(`Codec ${codecId} tidak didukung, seharusnya A_AAC`);

    const fragments = result.get(owner.attendeeId) ?? [];
    fragments.push({ startMs, codecPrivate, frames });
    result.set(owner.attendeeId, fragments);
  }
  return result;
}
