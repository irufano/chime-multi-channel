# Mekanisme dan fitur yang dipakai

Dokumen ini menjelaskan cara kerja aplikasi dari meeting sampai transkrip. Cara menjalankannya ada
di [README.md](README.md).

## Ide utamanya

Rekaman meeting biasa mencampur semua suara menjadi satu, lalu AI harus menebak siapa yang bicara
(*diarization*). Aplikasi ini tidak mencampur suara sejak awal:

1. Amazon Chime SDK mengirim suara setiap peserta ke tempat penyimpanan terpisah.
2. Setiap potongan audio membawa ID pesertanya.
3. Suara tiap peserta ditranskrip sendiri-sendiri, lalu digabung berdasarkan waktu.

Jadi nama di transkrip berasal dari data meeting, bukan hasil tebakan. Dua orang yang bicara
bersamaan juga tetap terpisah.

## Alur lengkap

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Server Bun
    participant C as Chime SDK
    participant K as Kinesis Video Streams
    participant T as S3 dan Transcribe

    B->>S: Buat atau gabung meeting
    S->>C: CreateMeeting, CreateAttendee
    S-->>B: Data meeting dan token peserta
    B->>C: Suara lewat WebRTC
    B->>S: Mulai rekam
    S->>C: CreateMediaStreamPipeline
    C->>K: Audio per peserta
    B->>S: Akhiri meeting
    S->>C: DeleteMeeting
    S->>K: Ambil fragment audio
    S->>S: Susun satu WAV per peserta
    S->>T: Transkrip setiap WAV
    T-->>S: Kata dan waktunya
    S-->>B: Transkrip gabungan
```

### 1. Bergabung ke meeting

Server membuat meeting dan *attendee* di Chime, lalu browser tersambung langsung ke Chime lewat
WebRTC. Suara tidak melewati server ini.

Nama peserta hanya disimpan di SQLite lokal. AWS menerima ID acak (`user-<uuid>`). Gabung lagi
dengan nama yang sama berarti memakai attendee yang sama, sehingga suaranya tetap di jalur yang sama.

### 2. Merekam

Tombol **Mulai rekam** membuat *media stream pipeline* berjenis `IndividualAudio`. Pipeline ini
menyalurkan suara setiap peserta ke stream Kinesis Video Streams (KVS) masing-masing. Suara sebelum
tombol ditekan tidak disimpan.

Audio tersimpan sebagai *fragment*, yaitu potongan MKV berisi audio AAC. Pada rekaman uji, satu
fragment panjangnya sekitar 2 detik. Fragment membawa tag `meetingId` dan `attendeeId`.

### 3. Mengakhiri meeting

Server menghapus meeting, dan pipeline ikut berhenti. Server menunggu 15 detik supaya fragment
terakhir sempat tersimpan, lalu mulai memproses.

### 4. Mengambil audio dari KVS

Server membaca semua stream di pool pada rentang waktu rekaman, lalu memilah fragment berdasarkan
tag. Penyaringan dengan `meetingId` diperlukan karena stream di pool dapat dipakai meeting lain.

Fragment terakhir saat stream ditutup ternyata tidak membawa tag, berbeda dari dokumentasi AWS.
Pemiliknya diambil dari fragment sebelumnya di stream yang sama, hanya bila waktunya menyambung
(jeda paling lama 1 detik). Selain itu, fragment dilewati dengan peringatan di terminal.

### 5. Menyusun WAV yang sejajar

Setiap peserta mendapat satu WAV mono 16 kHz. Semua WAV memakai awal dan akhir yang sama, dan bagian
tanpa suara diisi hening. Karena itu detik ke-10 di satu file adalah momen yang sama di file lain.

Posisi audio ditentukan dari `ProducerTimestamp` fragment. Selisih sampai 250 ms dianggap masih
menyambung. Jika lebih, audio ditempatkan ulang supaya selisih kecil tidak menumpuk.

Semua WAV juga digabung menjadi `multichannel.wav`, satu channel per peserta. File ini untuk
didengarkan atau dianalisis, bukan untuk transkripsi.

### 6. Membuat transkrip

Setiap WAV diunggah ke S3 dan ditranskrip sebagai job Amazon Transcribe terpisah, berjalan
bersamaan. Transcribe punya fitur *channel identification*, tetapi hanya untuk dua channel, jadi
tidak cukup untuk meeting sampai 10 orang.

Hasilnya berupa kata beserta waktunya. Kata dengan jeda sampai 0,8 detik digabung menjadi satu
ucapan, lalu ucapan semua peserta diurutkan berdasarkan waktu mulai.

Audio dan hasil di S3 dihapus setelah setiap job selesai atau gagal.

## Bagaimana suara menjadi nama

```text
tag attendeeId di fragment  ->  attendee di SQLite  ->  nama peserta
       (dari Chime)               (data lokal)
```

## Fitur AWS yang dipakai

| Layanan | Fitur | Gunanya di sini |
|---|---|---|
| Chime SDK Meetings | Meeting dan attendee | Ruang meeting WebRTC dan identitas tiap peserta |
| Chime SDK Media Pipelines | Media stream pipeline `IndividualAudio` | Mengirim suara tiap peserta secara terpisah |
| Chime SDK Media Pipelines | KVS stream pool | Kumpulan stream yang dialokasikan otomatis untuk peserta |
| Kinesis Video Streams | Penyimpanan fragment | Menyimpan audio sementara, 24 jam |
| S3 | Penyimpanan objek | Tempat singgah WAV dan hasil Transcribe |
| Transcribe | Batch transcription job | Mengubah suara menjadi teks beserta waktunya |
| IAM | Service-linked role | Mengizinkan media pipeline bekerja di akun Anda |

Izin yang dibutuhkan user AWS ada di [iam-policy.json](iam-policy.json), dan penjelasannya ada di
[README.md](README.md#izin-iam).

## Teknologi di aplikasi

| Bagian | Teknologi |
|---|---|
| Server, bundler, dan test | Bun |
| Halaman web | TypeScript, HTML, dan CSS tanpa framework |
| Sambungan audio di browser | `amazon-chime-sdk-js` |
| Data meeting dan peserta | SQLite (`bun:sqlite`) |
| Konversi audio | `ffmpeg` |
| Pembacaan MKV dan AAC | Parser kecil di `src/audio/` |

## Fitur aplikasi

- Gabung lewat link, maksimal 10 peserta.
- Sumber suara dari mikrofon atau file audio, supaya bisa dicoba sendirian.
- Gelombang suara langsung per peserta. Pudar berarti belum direkam, berwarna penuh berarti terekam.
  Gelombang ini memakai indikator volume Chime, bukan isi rekamannya.
- Status koneksi dan mic tiap peserta, serta durasi rekaman.
- Garis waktu bicara dan transkrip dengan warna yang sama untuk orang yang sama.
- Proses ulang dengan `bun run process <meetingId>` selama audio masih ada di KVS.

## Status meeting

```text
open ──rekam──> recording ──akhiri──> processing ──> done
  │                                        │
  └──akhiri──> ended                       └──> failed ──proses ulang──> done
```

| Status | Arti |
|---|---|
| `open` | Meeting berjalan, belum direkam |
| `recording` | Suara tiap peserta sedang direkam |
| `processing` | Meeting selesai, transkrip sedang disusun |
| `done` | Transkrip siap |
| `failed` | Pemrosesan gagal dan bisa diulang |
| `ended` | Meeting selesai tanpa pernah direkam |

Halaman web memeriksa status ini setiap 3 detik.

## Tempat data disimpan

| Data | Lokasi | Dihapus |
|---|---|---|
| Nama peserta dan status meeting | `data/research.sqlite` | Manual |
| WAV per peserta, `multichannel.wav`, transkrip | `data/<meetingId>/` | Manual |
| Audio asli per peserta | KVS | Otomatis setelah 24 jam |
| WAV dan hasil sementara | S3 | Setelah setiap job Transcribe selesai atau gagal |

Jika server mati di tengah transkripsi, file di S3 bisa tertinggal. `bun run setup` memasang
penghapusan otomatis setelah 1 hari, tetapi hanya pada bucket yang dibuatnya sendiri.

## Peta kode

| File | Isi |
|---|---|
| `web/app.ts` | Halaman web, sambungan audio, gelombang, dan transkrip |
| `src/server.ts` | API dan perpindahan status meeting |
| `src/db.ts` | Data meeting dan peserta di SQLite |
| `src/process.ts` | Urutan pemrosesan dari KVS sampai transkrip |
| `src/aws/chime.ts` | Meeting, attendee, dan pipeline rekaman |
| `src/aws/kvs.ts` | Mengambil fragment dan menentukan pemiliknya |
| `src/aws/transcribe.ts` | Unggah ke S3, jalankan Transcribe, lalu bersihkan |
| `src/audio/mkv.ts`, `src/audio/aac.ts` | Membaca isi fragment |
| `src/audio/timeline.ts` | Menyejajarkan waktu dan menulis WAV |
| `src/transcript.ts` | Menggabungkan kata menjadi ucapan |

## Batasan

- Satu perangkat yang dipakai beberapa orang tetap terbaca sebagai satu peserta.
- Dua orang di ruangan yang sama bisa saling terdengar di mikrofon masing-masing, sehingga ucapan
  yang sama dapat muncul di dua jalur.
- Transkrip dibuat setelah meeting selesai, bukan langsung saat meeting.
- Biaya Transcribe dihitung per peserta sepanjang rekaman: 30 menit dengan 4 peserta yang terekam
  berarti 120 menit transkripsi.
- Server hanya bisa dibuka dari komputer ini dan belum punya login.
