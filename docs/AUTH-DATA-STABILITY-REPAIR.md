# SIDAKSA — Auth, Data Connectivity & Stability Repair

> **Superseded 5 Dec 2026:** hosted storage design in this historical report was changed from Vercel Blob to Supabase Database. Use `docs/FINAL-PRODUCTION-STABILIZATION.md` for current instructions and acceptance status.

Tanggal verifikasi: 5 Desember 2026. Cakupan ini memperbaiki mismatch hosted state storage dan error penjelasan konflik yang ditemukan pada source saat ini. Verifikasi vendor live dan UAT belum dijalankan.

## Executive summary

- **PASS (source/test):** auth session dan protected API tidak dilemahkan; TypeScript, 365 tes, 6 tes tools, 7 browser scenarios, build, security scan, performance, compiled smoke, dan startup/recovery lulus.
- **PASS (private-store adapter):** hosted persistent state memakai Vercel Blob Private SDK dengan Production dan Preview terpisah, scope pathname, batas payload, ETag precondition untuk tulis, dan retensi.
- **NOT VERIFIED (live):** login dengan akun Supabase nyata, pembacaan Google Sheets nyata dari deployment, Blob OIDC pada Vercel, Preview, Production, cold start cloud, dan UAT pengguna. Suite menggunakan fixture sintetis dan server terisolasi.
- **NOT COMPLETE (DoD live):** jangan menganggap isu operasional pengguna telah ditutup sampai tes live dan QA independen terhadap deployment berhasil.

## Root cause dan dampak

### Hosted state/data error

Source `server/vercel-data.ts` mensyaratkan `SIDAKSA_SHEETS_STORE_URL` dan secret Apps Script untuk membuat handler data. Nilai itu tidak ada di `.env.example` atau instruksi produksi README, yang justru meminta Blob Private. Tes hosted `tests/backend/vercel-data.test.ts` masih mengharapkan kredensial Vercel Blob (`BLOB_STORE_ID`/token), dan gagal pada baseline: `privateBlobCredentials()` mengembalikan null. Akibatnya Vercel Functions gagal sebelum route data bisa menggunakan store persisten. Authentication function terpisah tetap bisa aktif; gejala pada user adalah API/dashboard gagal dimuat.

State snapshot, mapping, review, dan audit tidak dapat dipindah ke Google Sheets operasional karena Sheets adalah sumber baca-saja dan perubahan itu akan mengubah data pemilik. Menghilangkan penyimpanan persisten tanpa pengganti juga akan menghilangkan state saat cold start. Adapter dipulihkan ke Blob Private, sesuai rancangan deployment terdokumentasi.

### Login

Tidak ada kegagalan login yang dapat direproduksi dari source lokal/fixture. Jalur frontend sudah memakai Supabase SDK untuk persist/refresh session, memvalidasi token melalui `/api/me`, dan menahan protected tree saat status belum terverifikasi. Backend tetap memvalidasi token dan app metadata. Baseline typecheck lulus; auth unit tests dan browser tests lulus. **Root cause login live: NOT VERIFIED**, karena akses deployment/account dan kredensial uji live tidak tersedia pada sesi verifikasi ini.

### Error detail kandidat ambigu

`safeApiMessage()` menghasilkan pesan benar, tetapi capitalization `Kualitas Data` tidak cocok dengan teks UI/test yang mengharapkan “Kualitas data”. Ini membuat regression test gagal; diperbaiki menjadi tautan arahan teks “halaman Kualitas data”.

## File diubah

- `server/vercel-store.ts`: pulihkan adapter Vercel Blob Private; scope objek `sidaksa-private/`; OIDC `storeId` atau token eksplisit; baca uncached; batasi objek 24 MiB; conditional create/update melalui ETag; prune objek historis kedaluwarsa.
- `server/vercel-data.ts`: storage private adalah state store terpisah dari Google Sheets; tidak lagi mensyaratkan konfigurasi Apps Script yang tidak didokumentasikan; tanpa Blob data stateful gagal eksplisit sebagai `STORE_UNAVAILABLE`, bukan kosong/sukses palsu.
- `web/lib/api.ts`: perbaiki arahan AMBIGUOUS_ID dan pesan storage unavailable yang netral.
- `package.json`, `package-lock.json`: tambah `@vercel/blob@2.4.0` tepat; versi ini menghindari advisory high yang muncul saat mencoba latest.
- `.env.example`, `README.md`: dokumentasikan store private dan pemisahan Production/Preview.

Perubahan lokal yang telah ada sebelumnya pada `index.html`, `web/auth/Login.tsx`, `public/favicon.ico`, dan `public/logo.png` dipertahankan apa adanya.

## Alur setelah perbaikan

### Authentication

1. Frontend mendapat public Supabase config melalui `/api/public-config`.
2. Supabase SDK memulihkan/menyimpan session dan mengurus access-token refresh.
3. Auth controller mengirim bearer token ke `/api/me`; backend memvalidasi token serta `app_metadata` approval/role.
4. Protected API memvalidasi token dan izin per request. 401 membersihkan session lokal dan meminta login ulang; 403 mempertahankan sesi dan menjelaskan izin.

Tidak ada bypass atau endpoint data publik yang ditambahkan.

### Data

1. Service account server membaca tab Google Sheets yang diizinkan dengan scope baca-saja.
2. Normalisasi memvalidasi data dan aturan bisnis lalu membuat snapshot.
3. Snapshot/state privat disimpan di Blob Private terpisah: `sidaksa/v1/{production|preview}/...`; arsip berada di path privat yang sama.
4. Conditional ETag mencegah update stale menghapus state baru. Jika store gagal, API mengirim error; dashboard tidak menyajikan angka nol sebagai data sukses.
5. Snapshot last-known-good tetap dipakai ketika sync upstream gagal jika state store dapat dibaca. UI sudah menampilkan waktu sync dan indikator kegagalan.

## Environment

Semua nilai rahasia harus diatur pada Vercel project settings, tidak di Git atau frontend.

- `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`: auth runtime.
- `GOOGLE_SPREADSHEET_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON`: Google Sheets source runtime; service account diberi Viewer pada file.
- Production state: Vercel Private Blob OIDC `BLOB_STORE_ID` atau token legacy `BLOB_READ_WRITE_TOKEN`.
- Preview state: store privat berbeda `SIDAKSA_PREVIEW_BLOB_STORE_ID` atau token berbeda `SIDAKSA_PREVIEW_BLOB_READ_WRITE_TOKEN`. Production store/token sengaja tidak diwariskan oleh adapter preview.
- `SIDAKSA_WEB_ORIGIN` untuk domain khusus; `CRON_SECRET` dan `SIDAKSA_CRON_ENABLED=true` bila scheduler diaktifkan.

## Hasil pengujian

| Area | Hasil aktual |
|---|---|
| TypeScript | PASS |
| Tes unit/integrasi/regresi | PASS — 365 tes / 54 file |
| Python/tools | PASS — 6 tes |
| Browser E2E | PASS — 7 skenario dengan fixture sintetis |
| Production build | PASS; warning chunk frontend >500 kB tetap ada |
| Security bundle scan | PASS — 0 temuan |
| Performance fixture | PASS — p95 302.4 ms, target 2,000 ms |
| Compiled smoke, backup/restore terisolasi | PASS; liveIntegration=false |
| Startup/crash/cache recovery | PASS — environment sintetis |
| `npm audit --package-lock-only --omit=dev --audit-level=high` | PASS — 0 vulnerability pada dependency produksi yang diaudit |
| Supabase valid/invalid login, expiry dan refresh terhadap cloud | NOT VERIFIED |
| Google source live dan parity deployment | NOT VERIFIED |
| Vercel Blob OIDC/Preview/Production | NOT VERIFIED |
| UAT pengguna dan QA independen terpisah | NOT VERIFIED |

Baseline awal pada source sebelum perbaikan: typecheck PASS dan 362/365 tes PASS; tiga tes gagal (kontrak adapter Blob dan pesan FE-03, dua assertion). Setelah perbaikan, 365/365 tes lulus. Full `npm run verify` lulus pada 5 Desember 2026. Build tetap memberi warning ukuran chunk dan Supabase SDK dynamic import yang tidak efektif; bukan kegagalan build.

## Status Blob dan readiness

Vercel Blob tidak diperlukan untuk Supabase Auth atau pembacaan langsung Google source. Blob Private diperlukan untuk state aplikasi persisten pada arsitektur Vercel saat ini. Jika Blob tidak dikonfigurasi, handler tetap dapat diinisialisasi, public config/auth tetap terpisah, dan endpoint data gagal jelas dengan 503; filesystem `/tmp` tidak digunakan sebagai state permanen.

**Local readiness: PASS untuk source build dan fixture.** **Vercel deployment readiness: NOT VERIFIED** sampai OIDC store tersedia dan konfigurasi env diperiksa. **Production readiness: NOT VERIFIED** sampai login cloud, sync Google nyata, endpoint data, refresh/cold start, dan role diverifikasi pada deployment aktual. Tidak ada deploy atau perubahan konfigurasi eksternal dilakukan.

## Langkah deployment dan batas tersisa

1. Buat deployment Preview dengan Supabase project/test users dan Private Blob test store terpisah; jangan beri akses ke data Production.
2. Set env auth, service account Google baca-saja, dan storage Preview/Production sesuai environment.
3. Deploy commit hasil perubahan, lalu cek `/api/public-config`, `/api/me` tanpa token (401), `/api/status` setelah login, `/api/overview`, dan sync admin.
4. Uji browser login, refresh session, logout/login, direct protected URL, semua halaman, data parity terhadap snapshot, gangguan Sheets sementara dengan last-known-good, serta role leader tanpa kontak.
5. QA independen mengulang langkah di Preview dan merekam bukti tanpa token/password/private data; Production hanya setelah Preview dan UAT disetujui.

Belum terverifikasi: environment Vercel aktual, keanggotaan Blob store yang terhubung, provider/redirect Supabase cloud, akses Sheets service account cloud, 429/5xx vendor live, dan UAT. Temuan atau koneksi yang gagal di tahapan itu harus diperbaiki dan diuji ulang sebelum menyatakan Definition of Done selesai.
