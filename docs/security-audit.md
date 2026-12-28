# Security Audit — KyooRouter 0.1.0

Tanggal audit: **2026-12-28**
Ruang lingkup: seluruh source code di repositori ini (`apps/api`, `apps/dashboard`,
`scripts`, `Dockerfile`, `docker-compose.yml`), dependency tree, serta konfigurasi deployment.

## Metode

1. Review manual alur autentikasi, otorisasi, kriptografi, kuota, cache, routing,
   streaming, logging, SSRF, dan static file serving.
2. Menelusuri setiap route `/v1/*` dan `/api/*` beserta pemeriksaan aksesnya.
3. Menjalankan test suite yang ada dan menambah regression test keamanan.
4. Menjalankan suite terhadap **SQLite** dan **PostgreSQL 16**.
5. Build dan menjalankan stack **Docker Compose** (app + PostgreSQL), lalu memeriksa
   header HTTP, log, dan endpoint readiness.
6. `npm audit` untuk dependency production dan seluruh dependency.
7. Pemeriksaan tracked files untuk memastikan tidak ada `.env` atau secret asli yang
   ikut ter-commit.

## Ringkasan hasil

- Tidak ditemukan vulnerability **Critical/High** yang masih terbuka.
- 7 temuan Medium/Low diperbaiki.
- 1 risiko desain Medium dicatat dan tidak diubah karena mengubah semantik produk
  (lihat AUD-08).
- `npm audit`: **0 vulnerabilities** (production maupun full dependency tree).
- Test suite akhir: **13 file, 80 test lulus** pada SQLite dan pada PostgreSQL 16.

## Temuan dan tindakan

| ID | Severity | Status | Temuan | Lokasi | Perbaikan / bukti |
|---|---|---|---|---|---|
| AUD-01 | Medium | **Fixed** | Dua request setup pertama yang bersamaan dapat sama-sama melihat jumlah user = 0 dan membuat lebih dari satu admin. | `apps/api/src/routes/auth-routes.ts` | Count + insert dibungkus transaksi; PostgreSQL memakai `pg_advisory_xact_lock(727274002)`, SQLite memakai writer queue + `BEGIN IMMEDIATE`. Regression test `security.test.ts`: dua setup paralel → status `[200, 409]`, satu user. |
| AUD-02 | Medium | **Fixed** | Body error dari upstream (yang bisa menggemakan prompt) dipakai sebagai pesan error, sehingga tersimpan di `requests.error_message` dan dikembalikan ke klien. | `apps/api/src/upstream/adapters.ts`, `src/upstream/types.ts` | Pesan error upstream sekarang generik: `upstream error (<status>)`; body upstream tidak pernah disimpan/dikembalikan. Test `protocols.test.ts` memakai marker rahasia di body error upstream dan memastikan marker tidak ada di response, log API, maupun baris DB. |
| AUD-03 | Medium | **Fixed** | Token undangan berada di query string (`/invite?token=...`) sehingga bisa masuk access log, history, dan referrer. | `apps/api/src/routes/auth-routes.ts`, `src/app.ts`, `apps/dashboard/src/pages/AuthPages.tsx` | Token undangan dipindah ke URL fragment (`/invite#token=...`), yang tidak dikirim browser ke server. Access log juga men-strip query string melalui serializer dan `KyooLogController`. Ada unit test `safeLogUrl` dan test invite path di `security.test.ts`. Verifikasi manual server produksi: query `?token=...` tidak muncul di log. |
| AUD-04 | Medium | **Fixed** | Response API sensitif (secret API key sekali tampil, link undangan, output model) tidak memiliki `Cache-Control: no-store`. | `apps/api/src/app.ts` | Hook `onSend` menambahkan `Cache-Control: no-store` untuk `/api/*` dan `/v1/*`. Diuji di `dashboard.test.ts`. |
| AUD-05 | Medium | **Fixed** | Tidak ada header keamanan browser dasar (CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS saat cookie Secure). | `apps/api/src/app.ts` | Ditambahkan di hook `onSend`; CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`. Diuji di `dashboard.test.ts` dan pada container Docker. |
| AUD-06 | Low | **Fixed** | Admin terakhir dapat menurunkan role atau menonaktifkan dirinya sendiri, membuat dashboard terkunci (availability). | `apps/api/src/routes/auth-routes.ts` | `PATCH /api/users/:id` menolak perubahan yang menyisakan 0 admin aktif dengan `last_admin_required`. Diuji di `security.test.ts`. |
| AUD-07 | Low | **Fixed** | Timing login bisa membedakan email terdaftar/tidak (verifikasi argon2 hanya dijalankan jika user ada), dan map kegagalan login bisa tumbuh tanpa batas. | `apps/api/src/routes/auth-routes.ts` | Email yang tidak ada tetap menjalankan verifikasi argon2 terhadap dummy hash; entri map yang kedaluwarsa dibersihkan saat map besar. (Timing belum diukur dengan benchmark khusus.) |
| AUD-08 | Medium | **Accepted / documented** | Akun `member` dapat membuat API key tanpa batas dan memakai Playground tanpa kuota, sehingga budget per-key bukan batas kepercayaan terhadap member. | `admin-routes.ts` (`requireUser`), `gateway.ts` (`bypassQuota`) | Tidak diubah karena member memang didesain dapat membuat key sendiri dan memakai Playground. Rekomendasi: berikan akun member hanya ke pengguna tepercaya, atau tambahkan budget per-user / larangan self-service jika member tidak dipercaya. Per-key limits tetap efektif untuk client eksternal yang memegang key. |
| AUD-09 | Low | **Fixed** | Pembacaan body error upstream memakai `res.text()` tanpa batas ukuran. | `apps/api/src/upstream/adapters.ts` | Ditambahkan `readBodyLimited()` (maksimal 64 KB; sisa body dibatalkan). |
| AUD-10 | Low | **Fixed** | Base URL custom dengan query string diterima dan dapat membingungkan konstruksi URL upstream. | `apps/api/src/ssrf.ts` | Query string ditolak saat validasi; unit test di `test/unit/security.test.ts`. |
| AUD-11 | Low | **Accepted / documented** | Login failure limiter disimpan di memori per instance dan memakai `request.ip` dengan `trustProxy: false`; di belakang reverse proxy semua klien terlihat sebagai IP proxy. | `apps/api/src/routes/auth-routes.ts` | Tidak diubah. Ini adalah availability/throttling tambahan; cookie tetap `HttpOnly`, `SameSite=Strict`, dan `Secure` bila `COOKIE_SECURE=true`. Rate limit API key (RPM/TPM) tetap berbasis database. |
| AUD-12 | Info | **Documented** | Compose memakai `COOKIE_SECURE=false` secara default agar login bekerja di `http://localhost`. | `docker-compose.yml`, `README.md` | Set `COOKIE_SECURE=true` jika dashboard dilayani lewat HTTPS. Ini bukan bypass auth. |

## Kontrol yang diaudit dan hasilnya

### Autentikasi dan manajemen akun

- Password di-hash dengan argon2id (`memoryCost=19456`, `timeCost=2`, `parallelism=1`).
- API key klien berformat `kr_<prefix>_<secret>`, disimpan sebagai HMAC-SHA-256 dengan pepper; hanya prefix dan 4 karakter terakhir yang disimpan. Secret hanya dikembalikan sekali saat create/rotate.
- Rotasi menimpa hash pada baris yang sama, sehingga secret lama langsung invalid dan counter kuota tidak ter-reset.
- Key yang dicabut/kedaluwarsa ditolak 401.
- Session dan invitation token berupa random 256-bit dan disimpan sebagai SHA-256; cookie `HttpOnly`, `SameSite=Strict`, `Secure` mengikuti konfigurasi.
- Invitation single-use, kedaluwarsa 7 hari, dan pembuatan/penerimaannya dibatasi role admin.

### Otorisasi / IDOR

- `/api/providers`, `/api/models`, `/api/aliases`, `/api/users`, `/api/invitations`, `/api/settings`, `/api/health` → admin-only.
- `/api/keys` → member hanya melihat key miliknya; akses ke key member lain (PATCH, rotate, revoke, cache GET/DELETE) → 403. Diuji di `security.test.ts`.
- `/api/logs/:id` → member hanya log miliknya; list, statistik, dan active request di-scope ke `user_id`. Diuji dengan dua member.
- Playground menghasilkan log atas nama user yang login dan tidak pernah mengembalikan kredensial upstream.

### Kriptografi dan penyimpanan secret

- API key upstream dan body cache dienkripsi AES-256-GCM dengan IV acak 12 byte, auth tag 16 byte, dan AAD yang mengikat jenis entitas + ID (key ID / API key ID + cache key).
- Tampering ciphertext, AAD salah, dan master key salah ditolak; unit test di `crypto.test.ts`.
- Key upstream tidak pernah dikembalikan API admin; hanya label, 4 karakter terakhir, dan status.
- Tidak ada `.env` atau secret asli yang ter-commit. `git ls-files` hanya memuat `.env.example`.
- Request body dan header otentikasi tidak ditulis ke log aplikasi; access log men-strip query string.

### SSRF

- Divalidasi: hanya `http`/`https`, tanpa kredensial, tanpa fragment/query, port wajar; `https` wajib kecuali `ALLOW_INSECURE_UPSTREAM_HTTP=true`.
- Alamat yang diblokir: loopback, RFC1918, link-local, metadata `169.254.169.254`, CGNAT, multicast, unspecified, ULA, reserved, IPv4-mapped private, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`).
- DNS di-resolve, semua hasil diperiksa, koneksi dipin ke IP yang sudah divalidasi (custom undici `lookup`), redirect dinonaktifkan.
- Allowlist host / private upstream hanya lewat environment admin, bukan input pengguna.
- Test mencakup `localhost`, `127.0.0.1`, `10.x`, `169.254.169.254`, `::1`, `::ffff:127.0.0.1`, DNS rebinding, NAT64, 6to4, embedded credentials, dan integrasi API untuk base URL privat.
- Base URL provider resmi (OpenAI/Anthropic/Gemini) tidak dapat diubah dari dashboard.

### Injection dan validasi input

- Semua query SQL memakai parameter binding; nama tabel/kolom dinamis hanya berasal dari daftar konstanta internal.
- Tidak ada `eval`, `new Function`, `exec`, atau `dangerouslySetInnerHTML` di source aplikasi.
- Parser ingress memakai allowlist field; parameter yang tidak dikenal atau tidak dapat diterjemahkan menghasilkan `unsupported_parameter` / `unsupported_feature`, bukan diabaikan diam-diam.
- Ukuran body dibatasi 25 MB.

### CSRF / cookie / browser

- Cookie sesi `SameSite=Strict`; mutasi `/api/*` dengan header `Origin` lintas origin ditolak `csrf_origin_mismatch` (diuji di `security.test.ts`).
- CORS tidak diaktifkan, sehingga browser lintas origin tidak mendapat `Access-Control-Allow-Origin`.
- CSP dan header keamanan lain aktif; cookie `Secure` dapat diaktifkan lewat `COOKIE_SECURE=true`.

### Kuota dan konkurensi

- Reservasi token/biaya dilakukan atomik sebelum request upstream: `SELECT … FOR UPDATE` di PostgreSQL, writer queue + `BEGIN IMMEDIATE` di SQLite.
- Request konkuren tidak bisa melampaui token quota (diuji 4 request paralel, hanya 1 diterima); kegagalan upstream melepas reservasi; 429 lokal menyertakan `Retry-After`.
- Harga model yang belum diketahui tidak dianggap nol: request dengan cost quota ditolak `pricing_unknown`.
- Stream yang dibatalkan/gagal tanpa laporan usage menagih reservasi penuh agar tidak menjadi celah kuota.

### Cache

- Cache disabled by default, dipisahkan per `api_key_id` + hash request, dienkripsi, dan dihapus saat alias berubah atau key dirotasi/dicabut.
- Test memastikan key B tidak bisa membaca cache key A, TTL berlaku, purge berfungsi, response gagal tidak di-cache, dan isi cache tidak tersimpan plaintext.
- Request log tidak menyimpan prompt atau response; upstream error body juga tidak lagi tersimpan.

### Routing, retry, streaming

- 429 men-cooldown key sesuai `Retry-After` dan merotasi key lain; 5xx/timeout memakai exponential backoff dan fallback; circuit breaker membuka setelah ambang gagal.
- Tidak ada fallback setelah byte stream pertama dikirim; error setelah commit menjadi event error protokol dan status `stream_interrupted`.
- Pembatalan klien diteruskan ke upstream (diuji untuk non-stream dan stream yang sudah berjalan), reservasi dilepas, log `cancelled`.

### Dependency dan deployment

- `npm audit`: 0 vulnerabilities.
- Docker image berjalan sebagai user non-root `node`; `.dockerignore` mengecualikan `.env`, `data`, database SQLite, dan `node_modules`.
- Docker Compose tidak mengekspos port PostgreSQL ke host; app healthcheck memakai `/healthz`.
- Verifikasi Docker Compose: image terbangun, PostgreSQL sehat, app sehat, `/readyz` → `{"status":"ready","db":"postgres"}`, setup admin, pembuatan API key, login setelah restart, dan header keamanan muncul.

## Bukti eksekusi

```text
$ npm audit
found 0 vulnerabilities

$ npm audit --omit=dev
found 0 vulnerabilities

$ npm run test:all -w @kyoorouter/api          # SQLite
 Test Files  13 passed (13)
      Tests  80 passed (80)

$ TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres \
    npm run test:all -w @kyoorouter/api       # integration harness on PostgreSQL 16
 Test Files  13 passed (13)
      Tests  80 passed (80)
```

Verifikasi log produksi (server build dengan `LOG_LEVEL=info`, query token dikirim ke `/invite`, `/not-found`, `/api/auth/status`):
- URL di log muncul sebagai `/invite`, `/not-found`, `/api/auth/status` tanpa query.
- Jumlah kemunculan token/secret di log: `0`.

## Sisa risiko

- **AUD-08**: member tepercaya dapat membuat key tanpa limit dan memakai Playground tanpa kuota per-key.
- **AUD-11**: login throttle berbasis memori per instance dan `request.ip`; di belakang reverse proxy tanpa `trustProxy` semua klien berbagi bucket IP proxy.
- **AUD-12**: `COOKIE_SECURE` default Compose adalah `false` untuk localhost; wajib `true` di HTTPS.
- Verifikasi live ke API provider asli tetap belum dilakukan karena tidak ada kredensial provider; lihat `docs/provider-notes.md`.
