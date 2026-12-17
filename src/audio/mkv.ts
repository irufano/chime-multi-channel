/**
 * Parser MKV minimal untuk fragment Kinesis Video Streams.
 *
 * Respons GetMediaForFragmentList adalah deretan dokumen MKV, satu per fragment.
 * Elemen induk dilalui secara datar (masuk ke isinya tanpa memakai ukurannya),
 * sehingga Segment/Cluster dengan ukuran "unknown" tidak perlu perlakuan khusus.
 */
export interface MkvFragment {
  /** Nama tag dalam huruf kecil, misalnya `attendeeid`. */
  tags: Record<string, string>;
  codecId: string;
  codecPrivate: Uint8Array;
  frames: Uint8Array[];
}

const EBML_HEADER = 0x1a45dfa3;
const CODEC_ID = 0x86;
const CODEC_PRIVATE = 0x63a2;
const TAG_NAME = 0x45a3;
const TAG_STRING = 0x4487;
const BLOCK = 0xa1;
const SIMPLE_BLOCK = 0xa3;

const MASTERS = new Set([
  0x18538067, // Segment
  0x1f43b675, // Cluster
  0x1654ae6b, // Tracks
  0xae, // TrackEntry
  0x1254c367, // Tags
  0x7373, // Tag
  0x67c8, // SimpleTag
  0xa0, // BlockGroup
]);

const text = new TextDecoder();
const decodeString = (bytes: Uint8Array) => text.decode(bytes).replace(/\0+$/, "");

/** Panjang vint = jumlah nol di depan byte pertama + 1. */
function vintLength(buf: Uint8Array, pos: number, max: number): number {
  const first = buf[pos];
  if (first === undefined) throw new Error(`MKV terpotong di byte ${pos}`);
  const length = Math.clz32(first) - 23;
  if (length > max) throw new Error(`MKV tidak valid di byte ${pos}`);
  if (pos + length > buf.length) throw new Error(`MKV terpotong di byte ${pos}`);
  return length;
}

function readNumber(buf: Uint8Array, pos: number, length: number, firstByteMask = 0xff): number {
  let value = buf[pos]! & firstByteMask;
  for (let i = 1; i < length; i++) value = value * 256 + buf[pos + i]!;
  return value;
}

function readFrame(block: Uint8Array): Uint8Array {
  // Block = nomor track (vint) + timecode (2 byte) + flags (1 byte) + frame
  const headerLength = vintLength(block, 0, 8) + 3;
  if (block.length < headerLength) throw new Error("Block MKV terpotong");
  if (block[headerLength - 1]! & 0x06) throw new Error("Lacing MKV tidak didukung");
  return block.subarray(headerLength);
}

export function parseMkvFragments(buf: Uint8Array): MkvFragment[] {
  const fragments: MkvFragment[] = [];
  let current: MkvFragment | undefined;
  let tagName = "";
  let pos = 0;

  while (pos < buf.length) {
    const idLength = vintLength(buf, pos, 4);
    const id = readNumber(buf, pos, idLength);
    pos += idLength;

    const sizeLength = vintLength(buf, pos, 8);
    const size = readNumber(buf, pos, sizeLength, 0xff >> sizeLength);
    pos += sizeLength;

    if (id === EBML_HEADER) {
      current = { tags: {}, codecId: "", codecPrivate: new Uint8Array(), frames: [] };
      fragments.push(current);
    } else if (!current) {
      throw new Error("Data bukan MKV: header EBML tidak ditemukan");
    }
    if (MASTERS.has(id)) continue;

    if (pos + size > buf.length) throw new Error(`MKV terpotong di byte ${pos}`);
    const body = buf.subarray(pos, pos + size);
    pos += size;

    if (id === CODEC_ID) current.codecId = decodeString(body);
    else if (id === CODEC_PRIVATE) current.codecPrivate = body;
    else if (id === TAG_NAME) tagName = decodeString(body).toLowerCase();
    else if (id === TAG_STRING) current.tags[tagName] = decodeString(body);
    else if (id === SIMPLE_BLOCK || id === BLOCK) current.frames.push(readFrame(body));
  }
  return fragments;
}
