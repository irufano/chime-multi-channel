/** Membungkus frame AAC mentah dari MKV menjadi ADTS agar bisa dibaca ffmpeg. */
const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];
const SAMPLES_PER_FRAME = 1024;

export interface AacConfig {
  objectType: number;
  rateIndex: number;
  channels: number;
}

/** Membaca AudioSpecificConfig (ISO 14496-3) dari CodecPrivate. */
export function parseAacConfig(config: Uint8Array): AacConfig {
  if (config.length < 2) throw new Error("CodecPrivate AAC kosong atau tidak lengkap");
  const objectType = config[0]! >> 3;
  const rateIndex = ((config[0]! & 0x07) << 1) | (config[1]! >> 7);
  const channels = (config[1]! >> 3) & 0x0f;
  // ADTS hanya dapat menyatakan object type 1-4 dan sample rate yang ada di tabel.
  if (objectType < 1 || objectType > 4 || rateIndex >= SAMPLE_RATES.length) {
    throw new Error(`Konfigurasi AAC tidak didukung: objectType=${objectType} rateIndex=${rateIndex}`);
  }
  return { objectType, rateIndex, channels };
}

export function aacDurationMs(frameCount: number, config: AacConfig): number {
  return (frameCount * SAMPLES_PER_FRAME * 1000) / SAMPLE_RATES[config.rateIndex]!;
}

export function toAdts(
  frames: Uint8Array[],
  { objectType, rateIndex, channels }: AacConfig,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(frames.reduce((sum, frame) => sum + 7 + frame.length, 0));
  let pos = 0;
  for (const frame of frames) {
    const length = frame.length + 7;
    out[pos] = 0xff;
    out[pos + 1] = 0xf1;
    out[pos + 2] = ((objectType - 1) << 6) | (rateIndex << 2) | (channels >> 2);
    out[pos + 3] = ((channels & 3) << 6) | (length >> 11);
    out[pos + 4] = (length >> 3) & 0xff;
    out[pos + 5] = ((length & 7) << 5) | 0x1f;
    out[pos + 6] = 0xfc;
    out.set(frame, pos + 7);
    pos += length;
  }
  return out;
}
