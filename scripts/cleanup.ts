/** Menghapus pool KVS dan semua stream-nya. Bucket S3 dan folder data/ tidak disentuh. */
import { DeleteMediaPipelineKinesisVideoStreamPoolCommand } from "@aws-sdk/client-chime-sdk-media-pipelines";
import { DeleteStreamCommand } from "@aws-sdk/client-kinesis-video";
import { getPool, pipelines } from "../src/aws/chime.ts";
import { kvs, listPoolStreams } from "../src/aws/kvs.ts";
import { config } from "../src/config.ts";

const streams = await listPoolStreams();
console.log(`Region ${config.region}, pool ${config.poolName}, ${streams.length} stream:`);
for (const { name } of streams) console.log(`  ${name}`);

if (!Bun.argv.includes("--yes")) {
  console.log("\nBelum ada yang dihapus. Periksa daftar di atas, lalu jalankan: bun run cleanup --yes");
  process.exit(0);
}

const poolExists = () =>
  getPool().then(
    () => true,
    (error) => {
      if (error.name === "NotFoundException") return false;
      throw error;
    },
  );

if (await poolExists()) {
  await pipelines.send(new DeleteMediaPipelineKinesisVideoStreamPoolCommand({ Identifier: config.poolName }));
  // Stream baru boleh dihapus setelah pool benar-benar hilang.
  while (await poolExists()) {
    console.log("Menunggu pool terhapus (meeting yang masih berjalan menahan proses ini)...");
    await Bun.sleep(5000);
  }
}
for (const { name, arn } of streams) {
  await kvs.send(new DeleteStreamCommand({ StreamARN: arn }));
  console.log(`Dihapus: ${name}`);
}
console.log("Selesai.");
