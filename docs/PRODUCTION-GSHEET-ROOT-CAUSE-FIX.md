# SIDAKSA Production Google Sheets Root Cause

Pemeriksaan live dilakukan 5 Desember 2026 melalui HTTP GET ke deployment Production. Tidak ada login atau perubahan data yang dilakukan.

## Executive summary

- Homepage: **PASS**, HTTP 200.
- Supabase public config: **PASS**, HTTP 200 dan authConfigured true. Response tidak disalin lengkap di laporan.
- `/api/me` tanpa token: **PASS**, HTTP 401 `AUTH_REQUIRED`.
- `/api/status`: **FAIL**, HTTP 503 `SHEETS_UNCONFIGURED`.
- `/api/overview`: **FAIL**, HTTP 503 `SHEETS_UNCONFIGURED`.
- Google Auth, spreadsheet metadata, worksheet, range, data retrieval, normalization, dan dashboard payload: **BLOCKED** karena runtime berhenti di validasi konfigurasi sebelum tahapan tersebut.
- Production fix, data render, dan QA pada deployment: **NOT VERIFIED**. Tidak ada perubahan eksternal atau deployment.

## Root cause aktual yang terbukti

Pesan UI “Koneksi Google Sheets belum dikonfigurasi” berasal dari `safeApiMessage()` di `web/lib/api.ts` untuk error code `SHEETS_UNCONFIGURED`. Respons live menunjukkan backend menghasilkan kode yang sama, bukan hanya salah pemetaan pesan.

Di `server/vercel-data.ts`, `makeRuntimeHandler()` membaca `GOOGLE_SPREADSHEET_ID` dari `readConfig()` dan hanya membaca kredensial Production dari `GOOGLE_SERVICE_ACCOUNT_JSON`. Kemudian ia menghitung ulang:

```ts
config.sheetsConfigured = Boolean(config.spreadsheetId && config.credentialConfigured)
```

Vercel runtime juga menghapus `GOOGLE_APPLICATION_CREDENTIALS` path lokal dan mematikan ADC. Jika salah satu dari Spreadsheet ID atau JSON service account tidak tersedia/valid sebagai environment variable Production pada deployment yang aktif, fungsi berhenti di guard ini dan mengembalikan `503 SHEETS_UNCONFIGURED`. Karena environment project dan Vercel runtime logs tidak tersedia bagi pemeriksaan HTTP publik, bukti publik **tidak membedakan** apakah ID atau JSON (atau keduanya) yang hilang/tidak terpasang pada deployment. Tidak aman menyimpulkan mana yang salah tanpa log/config akses tepercaya.

Ini menjelaskan mengapa kredensial yang tampak “sudah dikonfigurasi” di tempat lain belum cukup: Vercel membaca runtime env deployment Production, bukan `.env` lokal atau path file dari komputer. Nama yang diperlukan source untuk credential hosted adalah `GOOGLE_SERVICE_ACCOUNT_JSON` berisi JSON service-account lengkap. Nilai harus tersedia pada Production dan deployment harus dibuat ulang setelah perubahan env.

## Batas penyebab yang berhasil ditentukan

Gagal pada tahap **sebelum Google credential parsing/auth dan sebelum Sheets API request**. Belum ada bukti request Google API dilakukan pada request tersebut. Karena itu permission file, API scope, tab name, range, network timeout, mapping, snapshot, atau rendering belum dapat menjadi penyebab dari respons 503 yang diamati.

## Status Vercel Blob

Blob bukan sumber operasional dan tidak diperlukan untuk membaca Google Sheets. State store privat dibutuhkan oleh arsitektur hosted saat ini untuk mempertahankan snapshot/mapping/review/audit lintas cold start. Guard `SHEETS_UNCONFIGURED` berjalan sebelum koneksi state store; respons live ini bukan `STORE_UNAVAILABLE` dan tidak membuktikan Blob sedang bermasalah.

## API response teredaksi

```text
GET /                         -> 200 text/html
GET /api/public-config        -> 200 application/json; authConfigured=true
GET /api/me (tanpa token)     -> 401 AUTH_REQUIRED
GET /api/status               -> 503 SHEETS_UNCONFIGURED
GET /api/overview             -> 503 SHEETS_UNCONFIGURED
```

Tidak ada bearer token, email, key, credential, atau data spreadsheet dalam laporan. Response `/api/public-config` sengaja hanya dicatat status dan auth flag; nilai konfigurasi publik tidak disalin.

## Pemeriksaan source dan tes

Nama error UI ditemukan pada `web/lib/api.ts`; guard Vercel berada pada `server/vercel-data.ts`; loader sumber ada pada `server/google.ts`; credential Google Vercel diteruskan sebagai object pada `server/google-auth.ts`. `.env.example` membedakan path kredensial lokal dari JSON service account runtime. Protected API tetap membutuhkan Supabase auth.

Tes sintetis yang sebelumnya lulus memeriksa parsing, retry 429/5xx, Google transport, normalization, snapshot, API authorization, dan browser rendering dengan fixture. Hasil itu tidak membuktikan environment atau akses cloud Vercel Production.

## Environment yang dipakai source

- `GOOGLE_SPREADSHEET_ID`: spreadsheet ID, dibaca dari runtime.
- `GOOGLE_SERVICE_ACCOUNT_JSON`: JSON service account lengkap pada Vercel Production; diberi izin Viewer pada spreadsheet dan scope Sheets read-only.
- `SUPABASE_URL` dan `SUPABASE_PUBLISHABLE_KEY`: Auth runtime; live public config tersedia.
- Private Blob Production/Preview: state persisten privat, bukan credential/source Google.

Jangan menaruh credential di `VITE_*`, Git, log, atau laporan. Jangan menggunakan `GOOGLE_APPLICATION_CREDENTIALS` path Windows di Vercel.

## Remaining blocker dan langkah validasi

Admin deployment perlu memeriksa **nama env saja** serta status availability untuk Production (tanpa menyalin nilainya): `GOOGLE_SPREADSHEET_ID` dan `GOOGLE_SERVICE_ACCOUNT_JSON`. Pastikan keduanya terset di environment Production, valid, lalu redeploy Production. Setelah deployment, ulangi pemeriksaan `/api/status` dan sync admin. Bila status kemudian bergeser ke error autentikasi/izin/source, diagnosis dapat berlanjut ke tahap vendor yang sesungguhnya.

Setelah konfigurasi aktif, QA berwenang perlu membuktikan bertahap: service-account auth, metadata, required worksheets, ranges, fetched row counts, normalized snapshot, protected endpoint, dan data pada halaman; cocokkan digest/count dengan snapshot sumber tanpa menampilkan baris pribadi. Uji refresh/login/navigasi berulang dan last-known-good pada gangguan terisolasi. Deployment, validasi data asli, 10 siklus production, serta independent QA masih **NOT VERIFIED**.
