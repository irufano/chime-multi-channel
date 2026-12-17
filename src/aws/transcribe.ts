import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  GetTranscriptionJobCommand,
  StartTranscriptionJobCommand,
  TranscribeClient,
} from "@aws-sdk/client-transcribe";
import { config } from "../config.ts";
import type { TranscribeItem } from "../transcript.ts";

const POLL_MS = 5000;

export const s3 = new S3Client({ region: config.region });
const transcribe = new TranscribeClient({ region: config.region });

/**
 * Mentranskrip satu WAV mono milik satu user. Audio dan hasilnya dihapus dari S3
 * setelah selesai; salinan lokal ada di folder data/.
 */
export async function transcribeWav(path: string, label: string): Promise<TranscribeItem[]> {
  const job = `${config.poolName}-${label}-${Date.now()}`;
  const audioKey = `${job}.wav`;
  const outputKey = `${job}.json`;
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: audioKey,
        Body: await Bun.file(path).bytes(),
        ContentType: "audio/wav",
      }),
    );
    await transcribe.send(
      new StartTranscriptionJobCommand({
        TranscriptionJobName: job,
        LanguageCode: config.languageCode,
        Media: { MediaFileUri: `s3://${config.bucket}/${audioKey}` },
        OutputBucketName: config.bucket,
        OutputKey: outputKey,
      }),
    );

    for (;;) {
      await Bun.sleep(POLL_MS);
      const { TranscriptionJob } = await transcribe.send(
        new GetTranscriptionJobCommand({ TranscriptionJobName: job }),
      );
      if (TranscriptionJob?.TranscriptionJobStatus === "FAILED") {
        throw new Error(`Transcribe gagal: ${TranscriptionJob.FailureReason}`);
      }
      if (TranscriptionJob?.TranscriptionJobStatus === "COMPLETED") break;
    }

    const { Body } = await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key: outputKey }));
    return JSON.parse(await Body!.transformToString()).results.items;
  } finally {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: config.bucket,
        Delete: { Objects: [{ Key: audioKey }, { Key: outputKey }] },
      }),
    );
  }
}
