import type { LanguageCode } from "@aws-sdk/client-transcribe";

if (!Bun.env.S3_BUCKET) {
  throw new Error("S3_BUCKET belum diisi. Lihat bagian Konfigurasi di README.md.");
}

export const config = {
  bucket: Bun.env.S3_BUCKET,
  region: Bun.env.AWS_REGION ?? "ap-southeast-1",
  languageCode: (Bun.env.LANGUAGE_CODE ?? "id-ID") as LanguageCode,
  poolName: Bun.env.KVS_POOL_NAME ?? "chime-research",
  port: Number(Bun.env.PORT ?? 3000),
};
