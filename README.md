# Riset multi-channel Amazon Chime SDK

Merekam suara setiap peserta meeting secara terpisah, lalu membuat transkrip yang sudah tahu
siapa yang bicara, tanpa diarization.

```text
Browser (tiap user) ──WebRTC──> Meeting Chime SDK
                                     │  media stream pipeline (IndividualAudio)
                                     ▼
                      Kinesis Video Streams, satu stream per attendee
                                     │  fragment AAC/MKV + tag meetingId & attendeeId
                                     ▼
              data/<meetingId>/user-*.wav        satu WAV mono per user
              data/<meetingId>/multichannel.wav  satu channel per user
                                     │  Amazon Transcribe, satu job per user
                                     ▼
              data/<meetingId>/transcript.json dan transcript.txt
```

Pemetaan suara ke nama: `attendeeId` di tag fragment → `externalUserId` acak → nama di SQLite
lokal. Nama asli tidak dikirim ke AWS.

Penjelasan lengkap cara kerja dan fitur yang dipakai ada di [ARCHITECTURE.md](ARCHITECTURE.md).

## Prasyarat

- [Bun](https://bun.sh) dan `ffmpeg`
- Kredensial AWS lewat `.env`, `aws configure`, atau SSO
- Resource berikut sudah ada di akun AWS. Aplikasi tidak membuatnya:
  - bucket S3, diisi ke `S3_BUCKET`
  - pool Kinesis Video Streams milik Chime SDK media pipelines, diisi ke `KVS_POOL_NAME`
  - service-linked role `AWSServiceRoleForAmazonChimeSDKMediaPipelines`

Jika belum ada, buat sekali lewat AWS CLI (sesuaikan nama dan region):

```bash
aws iam create-service-linked-role --aws-service-name mediapipelines.chime.amazonaws.com
aws s3 mb s3://NAMA-BUCKET --region ap-southeast-1
aws chime-sdk-media-pipelines create-media-pipeline-kinesis-video-stream-pool \
  --region ap-southeast-1 --pool-name chime-research \
  --stream-configuration Region=ap-southeast-1,DataRetentionInHours=24
```

## Konfigurasi

```bash
cp .env.example .env
```

Lalu isi `.env`:

| Variabel | Default | Keterangan |
|---|---|---|
| `S3_BUCKET` | wajib diisi | Tempat sementara audio untuk Transcribe. Nama harus unik secara global |
| `AWS_REGION` | `ap-southeast-1` | Harus mendukung control plane media pipeline |
| `LANGUAGE_CODE` | `id-ID` | Bahasa untuk Transcribe |
| `KVS_POOL_NAME` | `chime-research` | Nama pool Kinesis Video Streams |
| `PORT` | `3000` | Port server lokal |
| `DATA_DIR` | `./data` | Lokasi SQLite dan hasil |

## Menjalankan

```bash
bun install
bun run setup     # untuk membuat kvs pool name 'chime-research'
bun run dev       # buka http://localhost:3000
```

1. Isi nama, lalu **Buat meeting**.
2. Buka link peserta di tab lain dan gabung dengan nama berbeda.
3. Klik **Mulai rekam**. Audio sebelum ini tidak direkam.
4. Klik **Akhiri meeting** dan konfirmasi, lalu tunggu transkrip muncul di halaman.

Jika pemrosesan gagal, ulangi dengan `bun run process <meetingId>` selama data KVS masih ada (24 jam).

### Simulasi sendirian

Dua tab dengan mikrofon yang sama akan merekam suara yang sama di kedua channel. Pakai file audio
sebagai pengganti mikrofon:

```bash
say -v Damayanti -o budi.wav --data-format=LEI16@48000 "Selamat pagi, saya ingin menanyakan status pengajuan."
say -v Damayanti -o sari.wav --data-format=LEI16@48000 "Baik, saya bantu cek. Mohon tunggu sebentar."
```

Di tiap tab pilih **File audio**, gabung, mulai rekam, lalu klik **Putar file** bergantian.
Tombol yang sama menjeda dan melanjutkan. Suara file terdengar di tab yang memutarnya dan, lewat
meeting, di tab peserta lain. Bisukan tab lain (klik kanan tab → Mute site) jika terdengar dobel.

## Test

```bash
bun test
bun run typecheck
```

`test/flow.test.ts` menjalankan server asli terhadap AWS tiruan lokal, jadi tidak butuh akun dan
tidak menimbulkan biaya.

## Izin IAM

Policy siap pakai ada di [iam-policy.json](iam-policy.json). Tanpa izin ini, AWS menolak dengan
`AccessDeniedException`.

1. Ganti kedua `NAMA-BUCKET` dengan isi `S3_BUCKET`.
2. Login ke console AWS sebagai admin, lalu buka **IAM → Users → pilih user → Add permissions →
   Create inline policy**.
3. Pilih tab **JSON**, tempel isi file, lalu simpan.

| Izin | Dipakai untuk |
|---|---|
| `chime:CreateMeeting`, `GetMeeting`, `DeleteMeeting` | Membuat, membuka, dan mengakhiri meeting |
| `chime:CreateAttendee`, `GetAttendee` | Menambahkan peserta dan gabung ulang |
| `chime:CreateMediaStreamPipeline` | Memulai rekaman per peserta |
| `chime:GetMediaPipelineKinesisVideoStreamPool` | Mencari pool saat mulai merekam |
| `chime:CreateMediaPipelineKinesisVideoStreamPool` | Membuat pool, hanya untuk `bun run setup` |
| `kinesisvideo:*` yang tercantum | Membaca audio hasil rekaman |
| `transcribe:*` yang tercantum | Membuat transkrip |
| `s3:PutObject`, `GetObject`, `DeleteObject` | Menyimpan audio sementara untuk Transcribe |
| `s3:CreateBucket`, `ListBucket`, `PutLifecycleConfiguration` | Menyiapkan bucket, hanya untuk `bun run setup` |
| `iam:GetRole`, `CreateServiceLinkedRole` | Menyiapkan service-linked role, hanya untuk `bun run setup` |

`bun run cleanup --yes` butuh dua izin tambahan yang sengaja tidak dimasukkan karena bersifat
menghapus: `chime:DeleteMediaPipelineKinesisVideoStreamPool` dan `kinesisvideo:DeleteStream`.

Daftar ini disusun dari API yang dipanggil kode dan belum diuji dengan policy minimal.

## Biaya dan pembersihan

Meeting, pipeline, KVS, dan Transcribe semuanya berbayar. Transcribe dihitung **per user**: setiap
WAV sepanjang rekaman penuh, jadi meeting 30 menit dengan 4 user berarti 120 menit transkripsi.

```bash
bun run cleanup         # hanya menampilkan stream yang akan dihapus
bun run cleanup --yes   # menghapus pool dan stream-nya
```

Bucket S3 dan folder `data/` tidak ikut dihapus.

## Batasan

- Maksimal 10 peserta, mengikuti batas `ReservedStreamCapacity` untuk `IndividualAudio`.
- Satu perangkat yang dipakai beberapa orang tetap menjadi satu channel.
- Server hanya mendengarkan di `127.0.0.1` dan tidak punya login: siapa pun yang memakai nama yang
  sama dianggap user yang sama. Tambahkan autentikasi dan HTTPS sebelum dipakai dari perangkat lain.
- `data/` berisi rekaman suara. Folder ini ada di `.gitignore`, tetapi tidak dienkripsi.

## Yang perlu diamati saat uji di AWS

Dokumentasi AWS tidak menjelaskan hal-hal ini:

- Apakah mute menghasilkan audio hening atau celah fragment. Kode menangani keduanya.
- Apakah peserta yang keluar lalu masuk lagi tetap memakai stream yang sama. Kode menggabungkan
  semua stream dengan `attendeeId` yang sama.
- Seberapa sejajar waktu antar channel, karena penyelarasan bergantung pada `ProducerTimestamp`.

## Referensi

- [Membuat media stream pipeline](https://docs.aws.amazon.com/chime-sdk/latest/dg/create-stream-pipeline.html)
- [Format audio dan metadata fragment](https://docs.aws.amazon.com/chime-sdk/latest/dg/media-stream-tips-tricks.html)
- [Contoh resmi AWS](https://github.com/aws-samples/amazon-chime-sdk-media-streams)
