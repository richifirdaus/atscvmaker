# ATS CV Maker

Aplikasi pembuat CV ATS-friendly dengan tampilan modern SaaS (ungu-putih bersih), live preview A4, indikator kelengkapan CV, ekspor PDF & DOCX, penyimpanan lokal (`localStorage`), dan penulis bullet point berbasis Gemini API melalui Cloudflare Worker.

## Struktur Repo

```text
├── index.html      # Aplikasi web utama (single-file HTML + CSS + JS)
├── worker.js       # Cloudflare Worker ES Module (proxy Gemini API & stats)
├── wrangler.toml   # Konfigurasi deployment Cloudflare Worker
├── .gitignore      # Mengabaikan secret/cache lokal
└── README.md       # Dokumentasi & panduan deploy
```

## Fitur Utama

- **Editor Terstruktur & Tab Navigasi**: Data Diri, Pendidikan, Pengalaman Kerja, Organisasi, Sertifikasi, dan Keahlian dengan badge jumlah item.
- **Live A4 Preview & Progress Stepper**: Perubahan di form langsung tampil di kertas A4 beserta status kelengkapan bagian CV.
- **Pilihan Font ATS**: Times New Roman, Arial, Calibri, dan Helvetica (berlaku untuk preview, PDF, dan DOCX).
- **Validasi Export**: Nomor HP dan format Email wajib valid sebelum ekspor PDF/DOCX.
- **AI Bullet Writer**: Tombol `✨ Bantu Tulis dengan AI` memanggil `worker.js` tanpa mengekspos API key di frontend.
- **Simpan & Reset Lokal**: Data tersimpan otomatis saat klik **Simpan** ke `localStorage` (`ats_cv_maker_data_v3`).

## Setup & Deploy

### 1. Push ke GitHub

```bash
git init
git add .
git commit -m "Initial commit: ATS CV Maker redesign"
git branch -M main
git remote add origin https://github.com/USERNAME/ats-cv-maker.git
git push -u origin main
```

### 2. Deploy Backend (`worker.js`)

Via Cloudflare Dashboard atau Wrangler CLI:

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```

*(Opsional)* Untuk counter `X/100` permanen, buat KV namespace `CV_STATS` lalu uncomment bagian `[[kv_namespaces]]` di `wrangler.toml`.

### 3. Auto-Deploy Frontend (`index.html`)

Di Cloudflare Dashboard → **Workers & Pages** → **Create application** → **From Git repository** → pilih repo `ats-cv-maker`. Pastikan URL backend di `index.html` (`WORKER_URL`) mengarah ke Worker Anda.

## Keamanan

- Jangan pernah menyimpan `GEMINI_API_KEY` di `index.html` atau commit ke GitHub.
- Atur `ALLOWED_ORIGIN` pada `wrangler.toml` / Cloudflare Worker Variables ke domain produksi Anda.
