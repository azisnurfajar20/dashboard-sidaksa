# SIDAKSA — Direct Google Sheets Production Recovery

Tanggal: 5 Desember 2026

## Status saat laporan diperbarui

| Bagian | Status | Bukti / batas |
|---|---|---|
| Akar masalah penyimpanan menghalangi pembacaan | PASS | API Production sebelumnya memberi `STORE_UNAVAILABLE`; middleware hosted lama membuka state privat sebelum route data. |
| Arsitektur direct Google Sheets tanpa Blob/DB wajib | PASS | Perubahan source dan tes terarah; pembacaan operational route tidak memerlukan Supabase Database. |
| Typecheck dan tes terarah | PASS | `npm run typecheck` dan 52 tes backend/frontend terarah lulus pada 4 file. |
| Full unit suite | PASS | 383 tes pada 54 file lulus. |
| Python tools | PASS | 6 tes lulus. |
| Build production | PASS | Vite dan esbuild berhasil. Warning ukuran chunk 580 KB dan dynamic import Supabase yang tidak membuat chunk terpisah tetap ada. |
| Security scan | PASS | 0 temuan pada 4 bundle/files yang dipindai. |
| Browser E2E | PASS | 7 dari 7 tes lulus, termasuk role/redaksi, browser desktop/mobile, review, dan last-good behavior. |
| Performance | PASS | Fixture terisolasi 10.000 lamaran/20 pengguna: p95 230,46 ms; target 2.000 ms. |
| Smoke | PASS | Compiled entry, anonymous 401, private file protection, dan backup/restore sintetis. `liveIntegration=false`. |
| Recovery | PASS | Crash recovery, manual start, serta kompatibilitas cache lama lulus. `liveIntegration=false`. |
| Verifikasi penuh (`npm run verify`) | PASS | Seluruh check, E2E, performance, smoke, dan recovery berakhir dengan exit code 0. |
| Independent QA untuk source terakhir | PASS, synthetic | QA akhir lulus 37 tes terfokus dan composed-source checks untuk tab opsional hilang dengan cache hangat/dingin. |
| Vercel Production setelah perbaikan | NOT VERIFIED | Belum ada deployment perubahan ini. Respons 503 yang diketahui adalah dari versi lama. |
| Data asli Google Sheets terlihat di browser Production | NOT VERIFIED | Wajib dibuktikan setelah deploy dengan sesi pengguna berwenang. |

Laporan ini menggantikan asumsi pada dokumen stabilisasi lama bahwa database harus tersedia agar data utama dapat dibaca. Supabase Database tetap opsional untuk fitur yang menyimpan perubahan.

## Akar masalah

Versi hosted SIDAKSA sebelumnya menjalankan pembukaan Supabase private-state store pada middleware setiap permintaan API. Akibatnya, `/api/status`, `/api/overview`, dan rute data lain gagal sebelum loader Google Sheets sempat dipanggil bila tabel state privat tidak tersedia. Respons Production `STORE_UNAVAILABLE` yang ditunjukkan pemilik cocok dengan jalur tersebut; respons itu sendiri bukan bukti bahwa Google credential ditolak.

Google Sheets dan private persistence kini dipisahkan. Request data protected terlebih dahulu melewati autentikasi Supabase Auth dan pemeriksaan role, kemudian backend membaca Google Sheets. Kegagalan database tidak membatalkan pembacaan tersebut. Pengaturan tersimpan, mapping, audit, dan review tetap memakai database dan menyampaikan `PERSISTENCE_UNAVAILABLE` bila tidak tersedia.

## Perbandingan dengan Dashboard Marketing

| Area | Dashboard Marketing (referensi) | SIDAKSA setelah perbaikan |
|---|---|---|
| Pembaca Google | `GoogleAuth` server-side dengan `GOOGLE_SERVICE_ACCOUNT_JSON` pada hosted runtime; scope Sheets read-only. | `createGoogleSource` memakai Google Auth di backend; service account tetap hanya pada runtime server. |
| Pengambilan tab | Membaca nilai spreadsheet lewat Google Sheets API batch ranges. | Metadata menentukan row bounds, kemudian `values:batchGet` membaca nilai mentah/format; formula/number format dibaca untuk tab referensi sesuai kebutuhan normalisasi. |
| Pengolahan | Source dibaca, dinormalisasi, lalu dipakai oleh endpoint data. | Data dinormalisasi dan divalidasi sesuai aturan SIDAKSA sebelum protected API memberi payload. Aturan identitas/status tidak diganti dengan asumsi fuzzy. |
| Cache | Cache/penyimpanan lokal runtime yang dipakai proyek referensi bukan database wajib untuk koneksi Google. | Cache in-memory per instance selama 60 detik dengan deduplikasi in-flight; stale fallback hanya optimasi maksimum 10 menit untuk gangguan sementara. Cache bukan persistence bersama. |
| State/Auth | Pola autentikasi dan state proyek referensi berbeda dari role SIDAKSA. | Supabase Auth serta role dan redaksi SIDAKSA tetap dipertahankan. Tidak menyalin skema atau UI proyek referensi. |
| Vercel | Credential JSON hosted; path file lokal tidak berlaku. | Credential JSON hosted; filesystem dan migration tidak menjadi syarat load data operasional. |

## Mekanisme pembacaan baru

```text
Browser — bearer session Supabase
  → auth/role middleware
  → optional private state (maksimum menunggu 900 ms)
  → Google Sheets API langsung
  → normalize + validate SIDAKSA
  → protected API + `Cache-Control: private, no-store`
  → halaman dashboard
```

`optional private state` hanya menentukan apakah fitur persistence tersedia; state yang tidak ada/tidak dapat dibaca akan diganti state default untuk request baca. Data sumber utama berasal dari Sheets. Pembacaan deduplicated per kombinasi tab yang disetujui. Cache tidak dipakai untuk melewati auth atau mengirim data publik.

Satu tab referensi opsional yang hilang tidak menggagalkan tab operasional dan tab opsional lain. Status menandai kegagalan beserta nama tab, dan halaman yang membutuhkan tab itu menjawab `REFERENCE_UNAVAILABLE`. Hasil parsial juga disimpan pada cache pendek supaya setiap navigasi tidak mengulang kegagalan metadata yang sama. Tab wajib, struktur/header wajib, atau autentikasi Google yang gagal tetap menghasilkan error sumber yang sesuai.

Panggilan Google memiliki anggaran total 30 detik, timeout per request maksimum 6,5 detik dan paling banyak satu retry untuk kegagalan sementara. Error kredensial, izin, spreadsheet/tab, rate limit, timeout, serta struktur sumber dipetakan menjadi kode aman; key dan isi sel tidak dikirim ke browser.

## Fitur menurut kebutuhan persistence

**Tidak memerlukan database:** status dan dictionaries; overview/statistik; rekrutmen/lamaran; kandidat; mitra dan company; filter/search/pagination; temuan kualitas dari source; export; data keberangkatan hanya saat tab `Crew List Departure` disetujui dan tersedia.

**Memerlukan Supabase Database:** menyimpan manual mapping, review/status/catatan review, audit log, perubahan pengaturan referensi, serta state persisten lain. Tanpa DB, halaman baca tetap berjalan dalam mode baca saja dan operasi simpan memberi pesan yang tepat.

## Blob, migration, dan data historis

- Dependency runtime `@vercel/blob` tidak ada (`npm ls @vercel/blob` mengembalikan tree kosong). Tidak ada integrasi Vercel Blob yang dipakai runtime. Web `Blob` untuk unduhan CSV adalah API browser standar, bukan Vercel Blob.
- Tidak diperlukan migration Supabase untuk login atau initial read Google Sheets.
- Perubahan tidak menghapus tabel, file cache, atau record Supabase. Migration tidak dijalankan dan tidak ada ekspor/backup state historis dari Production pada pekerjaan ini.
- Karena state Production lama belum berhasil dibaca pada respons yang diberikan, keberadaan dan keterpulihan mapping/review/audit historis berstatus **NOT VERIFIED**. Mapping bertanda spreadsheet berbeda tidak diterapkan ke spreadsheet aktif dan tetap tersimpan apa adanya.

## Environment yang dipakai

| Nama | Kegunaan |
|---|---|
| `GOOGLE_SPREADSHEET_ID` | ID spreadsheet sumber; server-side. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | JSON lengkap service account sebagai Vercel server secret; beri akun itu akses Viewer ke spreadsheet. Jangan masukkan ke Git atau frontend. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path file kredensial hanya untuk lokal. Contoh path Windows tidak dapat dibaca dari Vercel. |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Konfigurasi Supabase Auth yang dipakai frontend/backend sebagaimana sebelumnya. |
| `SUPABASE_SECRET_KEY` / `SUPABASE_SERVICE_ROLE_KEY` | Opsional dan server-side saja; hanya untuk state persisten. Bukan syarat read Sheets. |
| `SIDAKSA_PREVIEW_SUPABASE_URL`, `SIDAKSA_PREVIEW_SUPABASE_SECRET_KEY` | Opsional untuk isolasi Preview persistence; bukan syarat Production read. |
| `CRON_SECRET`, `SIDAKSA_CRON_ENABLED` | Opsional untuk scheduler hosted yang diaktifkan. Manual/on-demand reads tidak bergantung pada migration atau scheduler. |

Gunakan environment `Production` di Vercel dan redeploy setelah perubahan env. Jika production menampilkan `GOOGLE_AUTH_FAILED`, `SOURCE_ACCESS_DENIED`, `SOURCE_NOT_FOUND`, atau `SOURCE_TIMEOUT`, itu adalah tahap diagnosis Google yang sebenarnya; jangan mengubah credential berdasarkan error lama `STORE_UNAVAILABLE`.

## File yang diubah

- Backend: `server/app.ts`, `server/vercel-data.ts`, `server/google.ts`, `server/supabase-state.ts`, `server/store.ts`, `server/domain/normalize.ts`.
- Kontrak: `shared/contracts.ts`.
- Frontend: `web/lib/api.ts`, `web/components/ui.tsx`, `web/components/MappingPanel.tsx`, `web/pages/Quality.tsx`, `web/pages/Settings.tsx`.
- Tes: `tests/backend/vercel-data.test.ts`, `tests/backend/google.test.ts`, `tests/backend/google-auth.test.ts`, `tests/backend/google-transport.test.ts`, `tests/frontend/monitor.test.tsx`, `tests/frontend/verified-findings.entry.tsx`, `tests/frontend/verified-findings.test.ts`.
- Konfigurasi dan dokumentasi: `.env.example`, `README.md`, file ini.

## Pengujian dan QA

| Pemeriksaan | Status | Hasil |
|---|---|---|
| TypeScript | PASS | `npm run typecheck` lulus. |
| Tes terarah backend/frontend | PASS | 52 tes lulus pada 4 file; mencakup Google transport, optional tab, Vercel routes/cache, dan UI persistence. |
| `npm run verify` penuh | PASS | 383 unit/54 file, 6 Python tools, build, security, 7 E2E, performance, smoke, dan recovery lulus. |
| Performance fixture | PASS | p95 230,46 ms (target 2.000 ms), synthetic only. |
| QA independen | PASS, synthetic | 37 tes terfokus; 18 request tanpa auth ditolak sebelum load DB/Sheets; actual Google adapter + hosted handler memeriksa partial/missing refs dan cache. Tidak memakai Production. |
| Google API dengan secret/data asli | NOT VERIFIED | Tes memakai transport dan workbook sintetis; nilai credential tidak diperiksa/dicetak. |
| Cek dependency Vercel Blob | PASS | `npm ls @vercel/blob` kosong; fungsi web Blob hanya untuk CSV download browser. |
| `git diff --check` | PASS | Tidak menemukan whitespace error. |

## Deployment, bukti Production, dan rollback

**Vercel deployment: NOT VERIFIED. Data asli tampil di Production: NOT VERIFIED.** Perubahan source harus lulus `npm run verify`, lalu dipush ke branch deployment. Setelah deployment aktif, bukti minimum adalah `/api/status` protected mengembalikan snapshot Google Sheets, `/api/overview` dan halaman data menjawab sukses, serta akun berwenang melihat angka yang cocok dengan sumber. `/api/me` tanpa sesi harus tetap `AUTH_REQUIRED`. Error dan response harus diperiksa tanpa menyimpan bearer token, private key, atau nilai pribadi ke laporan.

Deployment sebelumnya dapat dipulihkan dengan redeploy commit Production terakhir sebelum perubahan. Jangan menghapus state/database historical resource sebagai bagian dari rollback.

Remaining gate: push/deploy, login Production dengan akun berwenang, dan bukti pencocokan data nyata. Sampai seluruh gate live lulus, definition of done Production belum terpenuhi.
