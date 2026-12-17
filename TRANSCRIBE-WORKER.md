# Memisahkan proses transcribe

> Status: rancangan, belum diimplementasikan. Cara kerja yang berlaku sekarang ada di
> [ARCHITECTURE.md](ARCHITECTURE.md).

## Ringkasan

Sekarang server web mengerjakan semuanya dalam satu proses: mengambil audio dari KVS, menyusun WAV,
lalu membuat transkrip. Rancangan ini memecahnya menjadi dua tahap dengan S3 sebagai penghubung:

| Tahap | Dijalankan oleh | Masukan | Hasil |
|---|---|---|---|
| 1. Simpan rekaman | Server web | Audio di KVS | WAV per peserta dan `manifest.json` di S3 |
| 2. Transcribe | Worker terpisah | WAV dan `manifest.json` di S3 | `transcript.json` di S3 |

Cara merekam tidak berubah. Rekaman tetap penuh sejak **Mulai rekam** ditekan sampai meeting
diakhiri, dengan satu WAV per peserta.

## Alasan dipisah

- **Rekaman tidak bergantung pada transcribe.** Sekarang audio di S3 dihapus setelah ditranskrip, dan
  audio di KVS hilang setelah 24 jam. Nantinya rekaman tersimpan di S3 sebelum transcribe dimulai.
- **Transcribe bisa diulang kapan saja** selama rekaman masih ada di S3, tanpa KVS.
- **Tahan restart.** Sekarang proses setelah meeting hanya hidup di memori server. Jika server mati,
  meeting tersangkut di status `processing` sampai diproses ulang manual.
- **Worker bisa jalan di mesin lain** karena tidak membaca SQLite maupun folder `data/`.

## Alur

```mermaid
sequenceDiagram
    participant S as Server web
    participant K as KVS
    participant B as S3
    participant W as Worker
    participant T as Transcribe

    Note over S: Meeting diakhiri, status processing
    S->>S: Tunggu 15 detik
    S->>K: Ambil fragment audio
    S->>S: Susun satu WAV per peserta
    S->>B: Unggah semua WAV
    S->>B: Unggah manifest.json (terakhir)
    Note over S: Status transcribing
    W->>B: Cari manifest yang belum punya transkrip
    W->>T: Satu job per WAV
    T->>B: Baca WAV, tulis hasil mentah
    W->>B: Gabungkan, tulis transcript.json
    S->>B: Baca transcript.json
    S->>S: Pasang nama peserta
    Note over S: Status done
```

## Isi bucket S3

```text
recordings/<meetingId>/
  user-<uuid>.wav         satu per peserta, ditulis server
  manifest.json           ditulis server, selalu paling akhir
  transcript.json         ditulis worker jika berhasil
  error.json              ditulis worker jika gagal
transcribe-output/<meetingId>/
  user-<uuid>.json        hasil mentah Transcribe, sementara
```

`manifest.json` adalah tanda bahwa rekaman sudah lengkap. Karena ditulis terakhir, worker tidak akan
mengambil rekaman yang baru terunggah sebagian.

`multichannel.wav` tidak diunggah karena bisa dibuat ulang dari WAV per peserta.

### manifest.json

```json
{
  "meetingId": "0317766b-...",
  "startedAt": 1797417920906,
  "channels": [
    {
      "channel": 0,
      "externalUserId": "user-10820bec-...",
      "attendeeId": "f2bf8ab4-...",
      "file": "user-10820bec-....wav"
    }
  ]
}
```

### transcript.json

```json
{
  "meetingId": "0317766b-...",
  "utterances": [
    { "externalUserId": "user-10820bec-...", "start": 0.86, "end": 1.35, "text": "tes 1" }
  ]
}
```

**Nama peserta tidak boleh ada di kedua file ini.** Aplikasi sengaja tidak mengirim nama asli ke AWS,
dan aturan itu dipertahankan: server memasang nama dari SQLite setelah membaca hasilnya.

## Tahap 1: simpan rekaman (server web)

1. Tunggu 15 detik setelah meeting diakhiri, seperti sekarang.
2. Ambil fragment dari KVS dan susun WAV per peserta, seperti sekarang.
3. Unggah WAV satu per satu, lalu `manifest.json`.
4. Ubah status menjadi `transcribing`.

Saat server dinyalakan, meeting yang masih berstatus `processing` dilanjutkan dari awal tahap ini.
Ini aman karena nama file di S3 selalu sama. Batasnya tetap retensi KVS, yaitu 24 jam.

## Tahap 2: transcribe (worker)

Worker adalah satu proses yang mengulang langkah ini setiap 10 detik:

1. Daftar isi `recordings/`, lalu pilih meeting yang punya `manifest.json` tetapi belum punya
   `transcript.json` atau `error.json`.
2. Mulai satu job Transcribe per WAV. Transcribe membaca WAV langsung dari S3, jadi worker tidak perlu
   mengunduhnya.
3. Tunggu semua job, gabungkan kata menjadi ucapan, lalu urutkan berdasarkan waktu.
4. Tulis `transcript.json`, kemudian hapus `transcribe-output/<meetingId>/`.

**Nama job dibuat tetap:** `<KVS_POOL_NAME>-<externalUserId>`. Jika worker mati di tengah jalan lalu
mencoba lagi, Transcribe menolak nama yang sama dengan `ConflictException`. Worker lalu melanjutkan
menunggu job yang sudah ada, sehingga audio yang sama tidak ditagih dua kali.

### Kebutuhan worker

| Kebutuhan | Keterangan |
|---|---|
| Runtime | Bun. Tidak perlu `ffmpeg` |
| Paket | `@aws-sdk/client-s3`, `@aws-sdk/client-transcribe` |
| Konfigurasi | `S3_BUCKET`, `AWS_REGION`, `LANGUAGE_CODE`, `KVS_POOL_NAME` (hanya awalan nama job) |
| Kredensial AWS | Dengan izin di bawah |
| Jaringan | Hanya koneksi keluar ke AWS. Tidak perlu membuka port |

## Status meeting

```text
recording ──akhiri──> processing ──> transcribing ──> done
                          │               │
                          └──> failed <───┘
```

| Status | Arti |
|---|---|
| `processing` | Rekaman sedang disimpan ke S3 |
| `transcribing` | **Baru.** Rekaman sudah aman, menunggu worker |
| `done` | Transkrip siap |
| `failed` | Salah satu tahap gagal |

Worker tidak mengakses database. Saat halaman web menanyakan status meeting `transcribing`, server
memeriksa S3:

- Ada `transcript.json`: pasang nama, simpan ke `data/<meetingId>/` dalam bentuk yang sama seperti
  sekarang, lalu ubah status menjadi `done`.
- Ada `error.json`: kirim `failed` beserta pesannya ke halaman, tetapi **jangan** ubah status di
  SQLite. Dengan begitu halaman pulih sendiri setelah transcribe diulang.

## Jika gagal

| Kejadian | Yang terjadi | Tindakan |
|---|---|---|
| Server mati di tahap 1 | Dilanjutkan saat server menyala | Tidak ada, selama belum lewat 24 jam |
| Tahap 1 gagal | Status `failed`, belum ada manifest | `bun run process <meetingId>` dalam 24 jam |
| Worker mati | Meeting tetap `transcribing` | Nyalakan worker, pekerjaan dilanjutkan |
| Gangguan sementara ke AWS | Dicoba lagi, sampai 3 kali berturut-turut | Tidak ada |
| Job Transcribe gagal, atau 3 percobaan habis | Worker menulis `error.json` | `bun run transcribe <meetingId>` |

- `bun run process` menolak berjalan jika manifest sudah ada, karena rekamannya sudah aman.
- `bun run transcribe` menghapus `error.json` dan job yang gagal, lalu worker mengambilnya lagi. Job
  yang sudah berhasil tidak diulang.

## Izin IAM

Pisahkan menjadi dua identitas supaya worker tidak bisa mengakses meeting atau KVS.

| Izin | Server | Worker |
|---|---|---|
| `chime:*` dan `kinesisvideo:*` yang sudah ada di [iam-policy.json](iam-policy.json) | Ya | Tidak |
| `s3:ListBucket` pada bucket | Ya | Ya |
| `s3:GetObject` pada `recordings/*` | Ya | Ya |
| `s3:PutObject` pada `recordings/*` | Ya | Ya |
| `s3:DeleteObject` pada `recordings/*/error.json` | Tidak | Ya |
| `s3:GetObject`, `PutObject`, `DeleteObject` pada `transcribe-output/*` | Tidak | Ya |
| `transcribe:StartTranscriptionJob`, `GetTranscriptionJob`, `DeleteTranscriptionJob` | Tidak | Ya |

Server memerlukan `s3:ListBucket` walaupun tidak mendaftar isi bucket. Tanpa izin itu, S3 menjawab
[403, bukan 404](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html), untuk file yang
belum ada, sehingga "transkrip belum siap" tidak bisa dibedakan dari "akses ditolak".

Daftar ini disusun dari API yang akan dipanggil dan belum diuji di AWS.

## Penghapusan otomatis di S3

**Ubah ini sebelum menyimpan rekaman pertama.** Bucket yang dibuat `bun run setup` menghapus semua
isinya setelah 1 hari, jadi rekaman akan ikut hilang. Mengubah `scripts/setup.ts` saja tidak cukup,
karena script itu melewati bucket yang sudah ada.

| Awalan | Dihapus setelah |
|---|---|
| `recordings/` | Perlu diputuskan, usulan 30 hari |
| `transcribe-output/` | 7 hari, jaring pengaman jika worker mati |

Isi bucket adalah rekaman suara orang. Pastikan bucket tetap privat dan masa simpannya diketahui
peserta.

## Perubahan kode

| File | Perubahan |
|---|---|
| `src/aws/s3.ts` | **Baru.** Client S3 dan fungsi baca, tulis, daftar, hapus. Client dipindah dari `transcribe.ts` |
| `src/process.ts` | Menjadi tahap 1 saja: berhenti setelah mengunggah WAV dan manifest |
| `src/worker.ts` | **Baru.** Perulangan tahap 2 |
| `src/aws/transcribe.ts` | Menerima lokasi S3, memakai nama job tetap, tidak lagi mengunggah atau menghapus WAV |
| `src/transcript.ts` | Ucapan dari worker tanpa nama; nama dipasang server |
| `src/db.ts` | Status `transcribing` dan daftar meeting yang perlu dilanjutkan |
| `src/server.ts` | Melanjutkan `processing` saat menyala, memeriksa S3 saat `transcribing` |
| `web/app.ts` | Label status baru, dan perintah ulang sesuai tahap yang gagal |
| `scripts/transcribe.ts` | **Baru.** Mengulang tahap 2 |
| `scripts/setup.ts` | Aturan penghapusan per awalan, dan `s3` diimpor dari `src/aws/s3.ts` |
| `package.json` | Perintah `worker` dan `transcribe` |
| `iam-policy.json` | Dipecah menjadi policy server dan policy worker |
| `test/flow.test.ts` | Menjalankan worker, dan S3 tiruan mendukung daftar objek serta 404 |

## Urutan pengerjaan

1. Ubah aturan penghapusan di bucket.
2. Kerjakan tahap 1 dan simpan rekaman ke S3.
3. Kerjakan worker dan cara server membaca hasilnya.
4. Perbarui web, test, policy IAM, `README.md`, dan `ARCHITECTURE.md`.

Langkah 2 dan 3 dirilis bersama. Jika hanya langkah 2, meeting berhenti di `transcribing`.

## Dianggap selesai jika

- Meeting dengan dua peserta menghasilkan transkrip dan nama yang sama seperti sebelum dipisah.
- Worker dimatikan saat meeting selesai: rekaman tetap ada di S3, dan transkrip muncul setelah worker
  dinyalakan.
- Worker dimatikan saat job berjalan, lalu dinyalakan: tidak ada job kedua untuk WAV yang sama.
- Server dimatikan saat `processing`, lalu dinyalakan: rekaman tetap tersimpan.
- Job dibuat gagal: halaman menampilkan pesannya, dan `bun run transcribe` memulihkannya.
- Tidak ada nama asli peserta di S3 maupun di permintaan ke AWS.

## Batasan

- **Hanya satu worker.** Belum ada penguncian. Jika nanti perlu beberapa worker, atau jumlah rekaman
  membuat pendaftaran isi bucket lambat, kirim notifikasi S3 untuk `manifest.json` ke SQS dan biarkan
  worker membaca dari sana. Isi bucket dan tahap 1 tidak perlu berubah.
- **Durasi rekaman.** Batas Transcribe adalah 2 GB per file. Untuk durasi, dokumen AWS tidak seragam:
  [4 jam](https://docs.aws.amazon.com/transcribe/latest/dg/limits-guidelines.html) di satu halaman dan
  [8 jam](https://docs.aws.amazon.com/general/latest/gr/transcribe.html) di halaman lain. Anggap 4 jam
  sampai diuji.
- **Memori server.** Tahap 1 masih memuat satu WAV utuh ke RAM, sekitar 115 MB per jam rekaman,
  ditambah audio asli semua peserta.
- **Biaya.** Biaya Transcribe tidak berubah, tetap dihitung per peserta. Yang bertambah adalah
  penyimpanan S3, sekitar 115 MB per peserta per jam rekaman.

## Yang perlu diputuskan

1. Berapa lama rekaman disimpan di S3? Usulan: 30 hari.
2. Worker dijalankan di mana? Untuk riset cukup di mesin yang sama dengan server. Rancangannya sama
   jika nanti dipindah, misalnya ke ECS.
