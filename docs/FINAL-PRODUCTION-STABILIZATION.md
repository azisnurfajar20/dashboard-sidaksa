# SIDAKSA — Final Production Stabilization

Tanggal: 5 Desember 2026

## Ringkasan

Source sudah diubah untuk menghapus Vercel Blob dari runtime dan memindahkan state hosted ke Supabase Database. Google Sheets tetap satu-satunya sumber data operasional dan dibaca dengan service account read-only. **Source/fixture verification PASS; Production stabilization NOT COMPLETE** sampai migration, server-only database credentials, deploy, dan verifikasi dashboard live dilakukan.

## Root cause yang dibuktikan dari Production

DevTools Response yang diberikan pemilik menunjukkan:

```json
{"error":{"code":"STORE_UNAVAILABLE","message":"Penyimpanan privat SIDAKSA tidak tersedia."}}
```

Respons ini mengidentifikasi kegagalan pada private state store sebelum halaman dapat memuat status/dictionaries. Itu bukan `SHEETS_UNCONFIGURED` dan bukan bukti Google API ditolak. Source lama bergantung pada adapter Vercel Blob untuk membaca snapshot dan state (`server/vercel-store.ts`); jika Blob credential/store tidak ada atau operasi store gagal, `/api/status` mengembalikan 503. Local memakai filesystem privat dan tidak mengalami ketergantungan runtime hosted ini.

Sebelumnya, endpoint publik Production sempat merespons `SHEETS_UNCONFIGURED`, lalu setelah env diubah respons terautentikasi menunjukkan `STORE_UNAVAILABLE`. Ini adalah dua lapisan berbeda: Google runtime config dan state store. Status akhir Google API belum dapat dinilai sebelum private state DB dipasang dan `/api/sync` berhasil.

## Arsitektur baru

```text
Google Sheets (read-only)
       ↓ service account
Google Sheets API → normalize/validate → SIDAKSA APIs → dashboard
                                  ↘ Supabase DB (private state only)
```

Supabase Database menyimpan satu object per state/archive key untuk snapshot, mapping, review, sync metadata, dan audit. Tabel memiliki RLS aktif, akses `anon`/`authenticated` dicabut, dan operasi update memakai RPC compare-and-swap atomik agar konflik concurrent ditolak. `service_role`/secret hanya dipakai server-side. Tidak ada fallback filesystem Vercel.

Production dan Preview harus memakai database Supabase terpisah. Nama key dan URL Preview tidak diwariskan dari Production.

## Perubahan source

- `server/vercel-store.ts` dipindah menjadi `server/supabase-state.ts`; adapter baca/tulis/prune state memakai Supabase PostgREST dan CAS RPC.
- `server/vercel-data.ts` memakai adapter Supabase baru untuk persistent state.
- `supabase/migrations/202612050001_sidaksa_private_state.sql` membuat tabel privat dan RPC atomik.
- `package.json`/`package-lock.json`: dependency `@vercel/blob` dihapus.
- `.env.example` dan bagian deployment README diperbarui.
- `web/lib/api.ts`: `STORE_UNAVAILABLE` kini dijelaskan sebagai database privat.
- `tests/backend/vercel-data.test.ts`: menguji credential selection server-side, akses state, CAS persistence, dan route regression.

Supabase Auth tetap memakai publishable key pada client dan token verification pada backend. Tidak ada middleware yang dilemahkan. Data Google Sheets tidak ditulis atau diubah.

## Environment Vercel

Production:

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY` untuk Auth sebagaimana sebelumnya
- `SUPABASE_SECRET_KEY` atau `SUPABASE_SERVICE_ROLE_KEY` server-only untuk private state DB
- `GOOGLE_SPREADSHEET_ID`
- `GOOGLE_SERVICE_ACCOUNT_JSON` berisi JSON penuh; server-side saja
- `SIDAKSA_WEB_ORIGIN` bila menggunakan domain khusus

Preview memerlukan project/database terpisah melalui `SIDAKSA_PREVIEW_SUPABASE_URL` dan `SIDAKSA_PREVIEW_SUPABASE_SECRET_KEY`, serta environment Auth dan Google uji yang sesuai. Jangan beri Preview akses ke database atau spreadsheet Production.

Local tetap bisa menggunakan `GOOGLE_APPLICATION_CREDENTIALS` path lokal dan `.private/data`; perubahan database ini khusus state di hosted Vercel.

## Migration dan data lama

Migration SQL tersedia di `supabase/migrations/202612050001_sidaksa_private_state.sql`. Migration **belum diterapkan** ke Supabase karena tidak ada akses Supabase Admin/CLI pada sesi ini. Data dari Blob lama tidak diekspor atau dimigrasikan; endpoint lama saat ini melaporkan store unavailable, sehingga mapping/audit historis belum bisa dipulihkan dari bukti yang tersedia. Snapshot dapat dibangun ulang dari Google Sheets setelah database siap dan admin menjalankan sync. Jangan menyatakan mapping/audit lama telah dipertahankan sampai backup Blob tersedia dan dapat dimigrasikan.

## Verifikasi

| Pemeriksaan | Status |
|---|---|
| TypeScript | PASS |
| Tes terfokus hosted/auth/error | PASS — 19 tes |
| Full unit/integration | PASS — 366 tes / 54 file |
| Python tools | PASS — 6 tes |
| Browser E2E | PASS — 7 skenario fixture |
| Production build | PASS; warning ukuran chunk >500 kB tetap ada |
| Security bundle scan | PASS — 0 temuan |
| Performance fixture | PASS — p95 461.03 ms, target 2,000 ms |
| Compiled smoke dan startup/recovery | PASS; synthetic/unconfigured, liveIntegration=false |
| Dependency audit production lockfile | PASS — 0 vulnerability |
| Runtime source/lockfile references to Vercel Blob | PASS — none |
| SQL migration applied to Supabase | NOT VERIFIED |
| Real Supabase DB RPC/CAS against hosted project | NOT VERIFIED |
| Live Google Sheets auth/read/normalization on Vercel | NOT VERIFIED |
| Deployment, login and dashboard real-data validation | BLOCKED — no Vercel CLI or deployment credentials in this workspace |
| Independent QA against Production | NOT VERIFIED |

## Langkah release

1. Review dan apply migration SQL pada Supabase project SIDAKSA. Pastikan table grants/RLS dan RPC muncul tanpa mengubah tabel Auth.
2. Atur environment variables server-only di Vercel Production sesuai daftar di atas; jangan kirim secret ke Git/chat/frontend.
3. Commit/push source ke branch deployment dan redeploy Production. Tidak dilakukan dari sesi ini karena Vercel CLI tidak tersedia dan DB migration/env belum dapat dikonfirmasi.
4. Setelah deploy, login admin dan jalankan sync. Periksa `/api/status`; lalu cocokkan snapshot ID/count dengan pembacaan Google Sheets tanpa menyalin data pribadi.
5. Uji Overview, Rekrutmen, Kandidat, Mitra, Keberangkatan (hanya tab yang disetujui), Kualitas Data, Pengaturan, refresh, logout/login, dan cold start. Pastikan anonymous `/api/overview` tetap 401.
6. QA independen verifikasi data asli, role/redaction, CAS concurrent, failure mode, dan audit sebelum menyatakan siap produksi.

Rollback: redeploy commit sebelumnya bila build/runtime baru gagal. Jangan drop tabel atau hapus object/private state lama saat rollback. Setelah write baru masuk DB, sinkronkan ulang Google snapshot setelah rollout ulang; preserve migration/table untuk investigasi.
