# UI/UX Rework — Dashboard KyooRouter

Status: **checkpoint 1** — design system, layout/navigation, dan Overview selesai.
Halaman lain belum dirombak dan menunggu persetujuan sebelum dilanjutkan.

## 0. Bukti "sebelum"

Screenshot diambil dari aplikasi yang berjalan (`http://127.0.0.1:3120`) memakai
data demo (4 upstream, 6 model, 4 alias, 3 API key, 96 request, breaker Gemini
terbuka) dan Playwright Chromium headless.

Lokasi: `docs/screenshots/before/`

- `login.png`
- `overview.png`
- `providers.png`
- `aliases.png`
- `api-keys.png`
- `users.png`
- `logs.png`
- `playground.png`
- `settings.png`

Tampilan gelap **belum ada** sebelum rework, sehingga screenshot "sebelum" hanya
ada dalam tema terang. Tidak ada mode gelap yang bisa difoto.

## 1. Masalah UI/UX per halaman (urut dari paling mengganggu)

### Global / layout / login

1. Tidak ada dark mode; tidak mengikuti tema sistem.
2. Sidebar selalu terbuka 240 px, tanpa pengelompokan, tanpa tombol ciutkan, dan
   tanpa command palette.
3. Navigasi aktif memakai pill biru penuh; ikon dekoratif tidak konsisten.
4. Topbar membuang ruang; "Sign out" berupa tautan kecil terpisah, tidak ada menu akun.
5. Halaman login memakai gradien gelap generik ala template, bukan alat kerja developer.
6. Judul 2xl dan padding besar membuat informasi penting turun ke bawah lipatan.
7. Tidak ada toast, skeleton, empty state terarah, atau error state dengan tombol retry.
8. Angka tidak memakai tabular figures; ID/key/model tidak konsisten memakai monospace.
9. Tidak ada onboarding untuk user pertama.
10. Tidak ada mekanisme tema atau preferensi tampilan lain yang tersimpan.

### Overview (`/`)

1. Delapan kartu metrik besar dengan prioritas datar; **tidak ada p50/p95 latency**
   dan **error rate tidak ditampilkan sebagai metrik utama**.
2. Upstream bermasalah tidak tampil paling atas — tabel health diurutkan alfabetis,
   sehingga Gemini dengan breaker `open` justru muncul setelah Anthropic yang sehat.
3. Grafik memakai area bergradasi dan ukuran besar; rentang waktu tidak tersimpan di URL.
4. Grafik token/biaya terpisah dari grafik request tanpa kontrol metrik.
5. Empty state "No active requests right now." berada di kartu besar kosong tanpa langkah berikutnya.
6. Tabel health hanya menampilkan status breaker; key cooldown dan key aktif tidak terlihat.
7. Tidak ada TTFT di metrik utama dan tidak ada ringkasan cache/uptime yang mudah dipindai.
8. Layout hanya nyaman di desktop; 360 px/768 px tidak dirancang.

### Upstreams (`/providers`)

1. Setiap provider adalah kartu besar yang seragam; status kesehatan (breaker, cooldown,
   jumlah key aktif) terkubur di antara detail.
2. Form "Add an API key" diulang di setiap kartu dan memakan sepertiga lebar.
3. Tombol "Test connection" tidak menampilkan hasil yang menetap dan jelas per provider;
   hasil hanya muncul setelah aksi dan mudah hilang.
4. Semua aksi (Disable, Reset cooldown, Delete, Test, Fetch) bercampur di baris yang sama.
5. Halaman sangat panjang saat provider banyak; tidak ada wizard tambah provider.
6. Status key (enabled/cooldown/failure) tersebar dan sulit dibandingkan antar provider.

### Models & Aliases (`/aliases`)

1. Tabel target di kartu alias terpotong di sisi kanan: kolom "PRICE IN / OUT" terpotong
   di screenshot desktop 1440 px.
2. Tidak ada UI untuk mengubah urutan target; urutan hanya bisa ditentukan saat membuat.
3. Tidak ada simulasi "request ini akan diarahkan ke mana".
4. Strategi hanya berupa badge; konsekuensinya tidak dijelaskan di dekat kontrol.
5. Tabel model sangat lebar; input "Limits (tokens)" tidak berlabel jelas (hanya placeholder),
   harga menampilkan banyak nol trailing, dan model disabled bercampur tanpa filter.
6. Tidak ada empty state yang memandu langkah berikutnya.

### API Keys (`/keys`)

1. Tabel overflow dan terpotong di 1440 px: kolom "Expires" dan tombol aksi tidak terlihat
   tanpa scroll horizontal.
2. Sisa kuota tidak terlihat sebagai progress; hanya angka panjang "1,284,500 / 5,000,000".
3. Modal secret tidak memberikan contoh kode siap pakai (cURL/SDK).
4. Tidak ada pencarian/filter; daftar key panjang sulit dipindai.
5. Cache info baru muncul lewat tombol dan tidak ada status jumlah entri/ukuran/hit di tabel.
6. Status dan aksi destruktif (revoke) bercampur dengan aksi netral.

### Logs (`/logs`)

1. 50 baris membuat halaman sangat panjang (± 6.700 px pada screenshot); baris tinggi dan
   padding besar, tetapi detail fallback tidak terlihat tanpa membuka modal.
2. Hanya filter status, model exact-match, page size, dan auto-refresh; tidak ada pencarian
   teks, filter provider/key/ingress, atau rentang tanggal.
3. Filter tidak tersimpan di URL sehingga tidak bisa dibagikan.
4. Tidak ada indikator live tail yang jelas.
5. Klik baris membuka modal, bukan drawer; tidak ada timeline upaya fallback yang mudah dibaca.
6. Biaya, token, cache, dan fallback bercampur dalam kolom sempit; angka tidak tabular.

### Playground (`/playground`)

1. Hanya satu model, tidak ada streaming, tidak ada perbandingan dua model.
2. Tidak ada tombol "copy as cURL".
3. Kotak response kosong sangat besar dan tidak menjelaskan apa yang akan muncul.
4. Tidak ada shortcut submit atau petunjuk parameter.
5. Tidak ada riwayat percobaan.

### Users (`/users`)

1. Form undangan dan dua tabel terlihat datar tanpa hierarki; belum ada state loading/error
   yang konsisten.
2. Link undangan hanya muncul sekali di modal, tanpa penjelasan yang menonjol.
3. Tidak ada pembeda visual antara pending, accepted, dan expired yang tegas.

### Settings (`/settings`)

1. Semua 11 pengaturan berada dalam satu kartu panjang tanpa pengelompokan (cache, retry,
   breaker, timeout).
2. Penjelasan dan kontrol bercampur; tidak ada indikasi mana yang memengaruhi request baru
   secara langsung.
3. Tombol simpan jauh di bawah; tidak ada toast/konfirmasi yang konsisten.

## 2. Inventaris fitur yang ada (tidak boleh hilang)

| Halaman | Fitur |
|---|---|
| Login | Login email/password, error message, cookie session |
| Setup | Buat admin pertama (email, password, konfirmasi) |
| Invite | Accept invite via token, set password |
| Overview | Statistik request, success/error, token, biaya, avg latency, avg TTFT, active requests, DB health; range 1h/6h/24h/7d/30d; refresh; grafik request/error; grafik token/biaya; top models; active requests; upstream health |
| Upstreams | List provider; tambah provider (kind, base URL custom, timeout); enable/disable; tambah key terenkripsi; enable/disable/reset cooldown/delete key; test koneksi; fetch models |
| Models & Aliases | List alias + target berurutan/weight/harga; buat/edit/hapus alias; strategi routing; cache override + TTL; list model; enable/disable; harga input/output/cached USD per 1M token; max output tokens; context window |
| API Keys | List key; buat (nama, expiry, allowed models, RPM, TPM, token quota, cost quota USD); secret sekali tampil + copy; edit; rotate; revoke; cache stats + purge; owner email untuk admin |
| Users | List user; invite email/role; list/delete invitation; ubah role; disable/enable user; proteksi admin terakhir |
| Logs | List log dengan pagination; filter status/model/page size; auto-refresh; detail request; fallback trace per attempt; token, biaya, latency, TTFT, cache hit |
| Playground | Pilih alias; system instruction; prompt; max tokens; temperature; kirim request; tampilkan teks/tool calls/usage/request ID |
| Settings | Cache global on/off; TTL; default max output; max attempts; max attempts per target; retry base/max; breaker threshold/cooldown; default key cooldown; max Retry-After wait |
| Global | Login/logout, role admin/member, dark/light, command palette (baru) |

## 3. Design system (checkpoint 1)

Lokasi: `apps/dashboard/src/components/ui/`, `src/index.css`, `tailwind.config.js`,
`components.json`.

Komponen shadcn/ui (Radix + Tailwind + CVA):
`Button`, `Badge`, `Card`, `Input`, `Textarea`, `Label`, `Select`, `Dialog`,
`Sheet` (drawer), `DropdownMenu`, `Tabs`, `Table`, `Skeleton`, `Tooltip`,
`Switch`, `Separator`, `Command` (cmdk), `Sonner` (toast).
Komponen bersama tambahan: `StatusBadge`, `EmptyState`, `ErrorState`,
`TableSkeleton`, `CardsSkeleton`, `SkeletonChart`.

Token di `src/index.css` (CSS variables, light + dark):
- **Warna:** netral zinc; satu aksen biru (`--primary: 221.2 83.2% 53.3%`
  terang, `217.2 91.2% 59.8%` gelap). Hijau/kuning/merah hanya untuk status.
- **Tipografi:** system sans; mono untuk ID, key, nama model; `.tabular` untuk semua
  angka; base 14px.
- **Spacing:** skala 4px; tinggi kontrol 36px; topbar 48px; sidebar 240px / 56px ciut.
- **Radius:** 6px (`--radius: 0.375rem`); `sm`/`md`/`lg` diturunkan dari token.
- **Shadow:** `xs` dan `panel` halus; tidak ada gradient/dekorasi berlebihan.
- **Dark mode:** class `.dark` di `<html>`, `ThemeProvider` (`system` / `light` / `dark`)
  tersimpan di `localStorage` key `kyoo-theme` dan mengikuti `prefers-color-scheme`.

## 4. Navigasi dan layout (checkpoint 1)

- Sidebar dapat diciutkan menjadi 56px (ikon + tooltip) dan statusnya tersimpan di
  `localStorage` (`kyoo-sidebar-collapsed`).
- Di bawah 1024px sidebar menjadi off-canvas; item tidak dapat di-fokus saat tertutup.
- Pengelompokan: **Pantau** (Overview, Logs), **Routing** (Upstreams, Models & Aliases,
  Playground), **Akses** (API Keys, Users), **Sistem** (Settings).
- Tombol ciutkan memiliki `aria-label` dan `aria-pressed`; navigasi memakai `NavLink`
  dan focus ring; ada skip link "Lewati ke konten".
- Command palette: `Ctrl/Cmd + K`, pencarian halaman (dengan path), ganti tema,
  salin URL halaman, muat ulang data, keluar. Navigasi keyboard via panah + Enter + Esc.
- Topbar berisi breadcrumb grup/halaman, pencarian command palette, theme toggle, dan menu akun.
- `PageHeader` baru: judul + deskripsi ringkas + area aksi; stack di bawah 1024px.

## 5. Overview (checkpoint 1)

- **Upstream perlu perhatian** tampil paling atas saat ada breaker `open`/`half_open`
  (termasuk breaker terbuka yang sudah lewat cooldown → "siap probe"), key cooldown,
  atau tidak ada key aktif. Urutan: `open` → `half_open` → cooldown → tanpa key aktif.
- **Metrik utama:** requests, error rate, latency p50 (plus p95 & avg di hint),
  token (prompt/completion), biaya (plus cache hit & avg TTFT di hint), dan success
  rate di hint error rate.
- **Range** (`hours=1|6|24|168|720`) tersimpan di URL dan dipakai untuk request API.
- **Grafik** punya dua mode yang tersimpan di URL (`chart=tokens`): Requests & error,
  serta Token & biaya (dual axis). Grafik latency rata-rata per bucket.
- **Model teratas** dan **Active requests** tetap ada.
- **Kesehatan upstream** menampilkan semua provider, yang bermasalah di atas, beserta
  breaker, jumlah key aktif, dan key cooldown.
- State loading (skeleton), kosong (dengan langkah berikutnya), error (dengan retry),
  dan data besar (scroll area untuk tabel top model / active request) tersedia.
- Onboarding tiga langkah muncul saat belum ada request: tambah upstream → buat key →
  kirim request percobaan.

## 6. Perubahan backend (aditif, alasannya)

Diperlukan untuk memenuhi Overview "latensi p50/p95"; endpoint lama hanya
mengembalikan `avgLatencyMs`.

- **Endpoint yang sama:** `GET /api/stats/overview`
- **Field baru (aditif):** `totals.p50LatencyMs`, `totals.p95LatencyMs`
  (nearest-rank percentile dari `latency_ms` yang terisi pada rentang & scope user).
- Tidak ada field lama yang diubah/dihapus; tidak ada endpoint baru.
- Implementasi: `apps/api/src/telemetry.ts` (`percentile`, query latency).
- Tes: `apps/api/test/unit/telemetry.test.ts` dan
  `apps/api/test/integration/access-cache.test.ts`
  ("reports p50 and p95 latency in the overview statistics").
- Test suite lengkap: **14 file / 82 test lulus di SQLite dan PostgreSQL 16**.

## 7. Bukti "sesudah" Overview (checkpoint 1)

Lokasi: `docs/screenshots/after/`

- `overview-light-1440.png`, `overview-dark-1440.png`
- `overview-light-768.png`, `overview-dark-768.png`
- `overview-light-360.png`, `overview-dark-360.png`
- `overview-tokens-light-1440.png` (mode grafik Token & biaya)
- `overview-command-palette-dark.png`
- `overview-sidebar-collapsed-dark.png`

Verifikasi Playwright pada sesi screenshot:
- Login berhasil, semua halaman overview dimuat tanpa `console error` / `pageerror`
  (`console errors: []`).
- Tema berganti lewat kontrol UI (`html.dark`), bukan hanya localStorage.
- `Ctrl+K` membuka command palette.
- Sidebar dapat diciutkan dan dilebarkan kembali.
- Rentang berubah di URL: `/?hours=168`.
- Mode grafik berubah di URL: `/?hours=24&chart=tokens`.
- Screenshot diambil pada viewport 1440×900, 768×1024, dan 360×800.

## 8. Belum dikerjakan (menunggu persetujuan)

- Upstreams (wizard tambah provider, status kesehatan sekilas, hasil tes jelas)
- Models & Aliases (drag-and-drop + keyboard untuk urutan target, simulasi routing)
- API Keys (sisa kuota visual, secret sekali tampil + copy + contoh kode)
- Logs (search, filter, live tail, drawer timeline fallback)
- Playground (streaming, bandingkan dua model, copy cURL)
- Users, Settings, Login/Setup/Invite
- Playwright E2E final untuk semua fitur lama
- Screenshot "sesudah" untuk semua halaman di kedua tema
