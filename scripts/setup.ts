/** Menyiapkan service-linked role, bucket S3, dan pool KVS. Aman dijalankan berulang. */
import { CreateMediaPipelineKinesisVideoStreamPoolCommand } from "@aws-sdk/client-chime-sdk-media-pipelines";
import { CreateServiceLinkedRoleCommand, GetRoleCommand, IAMClient } from "@aws-sdk/client-iam";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketLifecycleConfigurationCommand,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import { getPool, pipelines } from "../src/aws/chime.ts";
import { s3 } from "../src/aws/transcribe.ts";
import { config } from "../src/config.ts";

const errorName = (error: unknown) => (error as Error).name;

const iam = new IAMClient({ region: config.region });
try {
  await iam.send(new GetRoleCommand({ RoleName: "AWSServiceRoleForAmazonChimeSDKMediaPipelines" }));
  console.log("Service-linked role: sudah ada");
} catch (error) {
  if (!errorName(error).startsWith("NoSuchEntity")) throw error;
  await iam.send(new CreateServiceLinkedRoleCommand({ AWSServiceName: "mediapipelines.chime.amazonaws.com" }));
  console.log("Service-linked role: dibuat");
}

try {
  await s3.send(new HeadBucketCommand({ Bucket: config.bucket }));
  console.log(`Bucket ${config.bucket}: sudah ada`);
} catch (error) {
  if (errorName(error) !== "NotFound") throw error;
  await s3.send(
    new CreateBucketCommand({
      Bucket: config.bucket,
      // us-east-1 tidak menerima LocationConstraint.
      CreateBucketConfiguration:
        config.region === "us-east-1"
          ? undefined
          : { LocationConstraint: config.region as BucketLocationConstraint },
    }),
  );
  // Jaring pengaman bila proses mati sebelum sempat menghapus audio.
  await s3.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: config.bucket,
      LifecycleConfiguration: {
        Rules: [{ ID: "expire-audio", Status: "Enabled", Filter: { Prefix: "" }, Expiration: { Days: 1 } }],
      },
    }),
  );
  console.log(`Bucket ${config.bucket}: dibuat, isi dihapus otomatis setelah 1 hari`);
}

try {
  await getPool();
} catch (error) {
  if (errorName(error) !== "NotFoundException") throw error;
  await pipelines.send(
    new CreateMediaPipelineKinesisVideoStreamPoolCommand({
      PoolName: config.poolName,
      StreamConfiguration: { Region: config.region, DataRetentionInHours: 24 },
    }),
  );
}
for (;;) {
  const { PoolStatus } = await getPool();
  console.log(`Pool ${config.poolName}: ${PoolStatus}`);
  if (PoolStatus === "ACTIVE") break;
  if (PoolStatus === "FAILED" || PoolStatus === "DELETING") throw new Error(`Pool berstatus ${PoolStatus}`);
  await Bun.sleep(3000);
}
console.log("Siap. Jalankan: bun run dev");
