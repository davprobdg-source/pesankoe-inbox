# Inbox pesankoe.web.id

Inbox email sederhana untuk domain **pesankoe.web.id** — menerima email
verifikasi pendaftaran akun-akun Muse baru di alamat apa pun
(`muse01@`, `muse02@`, …) dan menampilkannya di halaman web yang
terproteksi token. Dibangun di atas **Cloudflare Email Routing + Email
Worker + KV**, tanpa server dan tanpa dependensi npm.

## Alur

```
Email ke <apa-saja>@pesankoe.web.id
  -> MX Cloudflare (route1/2/3.mx.cloudflare.net, dipasang otomatis
     saat Email Routing diaktifkan)
  -> Email Routing: catch-all rule -> Send to a Worker
  -> Worker "pesankoe-inbox", handler email()
       - baca raw MIME (sekali pakai, langsung di-buffer)
       - parse: From / To / Subject / teks / HTML / lampiran
       - deteksi kode verifikasi + tautan masuk (magic link)
       - simpan 1 record JSON ke KV (TTL 30 hari)
  -> Inbox web (Worker yang sama, handler fetch())
       - daftar email, detail, salin kode, hapus
       - hanya bisa dibuka dengan token rahasia (secret INBOX_TOKEN)
```

## File

| File | Isi |
| --- | --- |
| `worker.js` | Satu-satunya file Worker: handler `email()`, handler `fetch()` (inbox web + API), parser MIME tanpa dependensi, ekstraksi kode/tautan, auth token |
| `wrangler.toml` | Konfigurasi Worker: nama `pesankoe-inbox`, binding KV `INBOX_KV`, `keep_vars = true` (secret di dashboard tidak tertimpa saat deploy) |
| `test/parse.test.mjs` | Uji parser MIME + deteksi kode (3 fixture `.eml`) |
| `test/fetch.test.mjs` | Uji end-to-end `email()` + `fetch()` dengan KV tiruan |
| `test/fixtures/*.eml` | Contoh email: multipart QP+base64, single-part base64, multipart + lampiran |

Jalankan uji: `node test/parse.test.mjs && node test/fetch.test.mjs`
Validasi bundling: `npx wrangler deploy --dry-run`

## Desain (keputusan penting)

- **Tanpa dependensi npm.** Parser MIME ditulis sendiri (base64,
  quoted-printable, RFC 2047 encoded-word, multipart, strip HTML). Alasan:
  Workers Builds di repo ini memakai build command `None` (pola yang sama
  seperti Worker perawatan) — nol dependensi berarti nol risiko gagal
  install saat deploy.
- **Penyimpanan KV.** Satu record per email, key `mail:<epoch-ms>-<id>`
  (urut kronologis), value JSON: from/to/subject/date, teks (maks 8.000
  karakter), HTML (maks 8.000), kode terdeteksi + konteks, tautan, nama
  lampiran, ukuran. TTL 30 hari — kode verifikasi memang berumur pendek.
  Email > 512 KB hanya disimpan metadatanya. **Isi lampiran tidak
  disimpan**, hanya namanya.
- **Deteksi kode.** Regex berlapis: (1) angka 4–8 digit setelah kata kunci
  code/kode/OTP/verifikasi/konfirmasi/dll, (2) kode undangan gaya
  `MUSE-XXXX-XXXX`, (3) 6 digit berdiri sendiri, (4) fallback angka 4–8
  digit. Tautan `https://…` diekstrak sebagai magic link yang bisa diklik.
- **Auth.** Secret `INBOX_TOKEN` (dashboard Worker, bukan di repo).
  Token diterima lewat `?token=…`, header `Authorization: Bearer …`, atau
  cookie `inbox_token` (HttpOnly, 7 hari, diset otomatis saat login pertama
  lewat URL). Perbandingan token memakai SHA-256. Tanpa secret terpasang,
  semua endpoint kecuali `/api/health` menjawab 503 `not_configured`.
- **Keamanan lain.** Isi email tidak pernah ditulis ke log (hanya jejak
  error minimal). Semua konten dinamis di-escape di halaman inbox (anti
  XSS dari isi email). Email tidak pernah diteruskan ke mana pun — hanya
  disimpan dan dibaca lewat inbox.
- **Tidak ada folder `functions/`** di repo ini — folder itu membuat
  Workers Builds gagal di tahap deploy (pelajaran dari repo perawatan).

## Deploy (urut — semua langkah di bawah butuh dashboard Cloudflare bos)

### 1. Repo GitHub baru
Buat repo publik **`davprobdg-source/pesankoe-inbox`**, branch `main`,
lalu push seluruh isi folder ini. Jangan sentuh repo `perawatan`.

### 2. KV namespace
Dashboard Cloudflare → **Workers & Pages → KV** → **Create a namespace**,
nama `pesankoe-inbox` → salin **ID**-nya → ganti placeholder
`00000000000000000000000000000000` di `wrangler.toml` → commit + push.

### 3. Worker + Workers Builds
Dashboard → **Workers & Pages → Create → Worker**, nama
`pesankoe-inbox` → **Settings → Builds → Connect** repo
`davprobdg-source/pesankoe-inbox` (branch `main`, build command **None**,
deploy command **`npx wrangler deploy`**, root `/`).
Deploy pertama akan jalan otomatis setelah repo terhubung.
URL inbox: `https://pesankoe-inbox.<subdomain>.workers.dev`
(subdomain terlihat di dashboard Worker).

### 4. Secret token inbox
Hasilkan token acak yang panjang, mis. di terminal:
`openssl rand -hex 24`
Lalu di dashboard Worker → **Settings → Variables and Secrets** →
**Add** secret **`INBOX_TOKEN`** = token tadi (Production).
Token ini JANGAN ditulis di repo/chat. URL inbox jadinya:
`https://pesankoe-inbox.<subdomain>.workers.dev/?token=<TOKEN>`

### 5. Aktifkan Email Routing di zona pesankoe.web.id
Dashboard → pilih domain **pesankoe.web.id** → **Email → Email Routing**
→ **Get Started**. Cloudflare menambahkan otomatis record MX
(`route1/2/3.mx.cloudflare.net`) + TXT SPF. Syarat: zona berstatus
**Active** (nameserver domain sudah mengarah ke Cloudflare) dan tidak ada
record MX lain di zona itu.

### 6. Catch-all ke Worker
Masih di **Email Routing → Routing Rules** → bagian **Catch-all address**
→ **Enable/Edit** → Action: **Send to a Worker** → pilih Worker
**`pesankoe-inbox`** → **Save**. (Aturan bernama spesifik selalu menang
atas catch-all — tidak ada aturan bernama di sini, jadi semua alamat
@pesankoe.web.id masuk ke Worker.)

### 7. Uji end-to-end
1. `GET https://pesankoe-inbox.<subdomain>.workers.dev/api/health`
   → harus `{"ok":true,"kv":true,"configured":true}`.
2. Dari Gmail, kirim email percobaan ke `muse01@pesankoe.web.id` dengan
   subjek `Tes kode 482913` (MX baru bisa butuh beberapa menit–jam
   pertama kali).
3. Buka URL inbox + token → email percobaan muncul dengan kode **482913**
   yang bisa disalin.
4. Kalau email tidak sampai: cek **Email Routing → Overview** (status +
   error), pastikan MX record sudah propagasi (`dig MX pesankoe.web.id`).

### 8. Opsional — domain sendiri untuk inbox
Workers & Pages → Worker `pesankoe-inbox` → **Settings → Domains** →
**Add Custom Domain** → `inbox.pesankoe.web.id`. (Tidak wajib;
workers.dev sudah cukup.)

## Cara pakai harian

1. Daftar akun Muse baru dengan alamat mis. `muse01@pesankoe.web.id`.
2. Buka inbox (URL + token, sekali saja — sesudahnya cookie berlaku 7 hari).
3. Kode verifikasi muncul di kartu email + tombol **Salin**; tautan masuk
   (magic link) bisa diklik langsung.
4. Hapus email yang sudah dipakai dengan tombol **Hapus** di detail.
5. Pencatatan akun (nama akun, email, status, kode undangan) tetap di
   spreadsheet **Registry Akun Muse — pesankoe.web.id** (Google Sheets,
   sudah terhubung) — inbox ini hanya untuk membaca kode, bukan registry.
6. Putar token kapan saja: ganti secret `INBOX_TOKEN` di dashboard
   (URL lama langsung mati).

## Batasan yang perlu diketahui

- **Tanpa filter spam.** Siapa pun yang tahu alamat `xxx@pesankoe.web.id`
  bisa mengirim email ke inbox. Token melindungi *pembacaan*, bukan
  *pengiriman*. Kalau suatu alamat mulai dibanjiri spam, buat routing rule
  khusus untuk alamat itu dengan aksi Drop, atau ganti alamat.
- **Bukan arsip jangka panjang.** Email terhapus otomatis setelah 30 hari;
  lampiran tidak disimpan isinya.
- **Satu arah (terima saja).** Worker ini tidak mengirim email.
- **Email non-UTF-8 langka** (mis. charset lama 8-bit) bisa ter-decode
  tidak sempurna di bagian teks; kode angka tetap terbaca karena angkanya
  ASCII.
Workers Builds connected 2026-12-03.
