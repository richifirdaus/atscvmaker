# ATS CV Hub — Buat & Review CV ATS

Platform satu pintu untuk **membuat CV ATS-friendly** dan **mereview CV ATS dengan skor & contoh perbaikan** (format 6 bagian standar rekruter, export PDF & Word `.docx`).

## Struktur Repo

```text
├── index.html       # Frontend GitHub Pages (Tab Buat CV + Tab Review CV ATS)
├── worker.js        # Cloudflare Worker (proxy Gemini API)
├── wrangler.toml    # Konfigurasi Cloudflare Worker
├── .gitignore       # Mengabaikan file sensitif & cache
└── README.md        # Panduan deploy
```

## Fitur Utama

1. **Tab Buat CV (ATS CV Maker)**
   - Tema teal, sky cyan, dan amber bersih dengan ikon CV modern (inline SVG).
   - Kolom headline lengkap: `Kota, Provinsi | No. HP | Email | LinkedIn | Link Portofolio` (validasi URL wajib `https://` / `http://` jika diisi & aktif sebagai hyperlink).
   - Bagian fleksibel **Lainnya (Proyek, Volunteer, dll.)** dengan judul yang bisa diubah.
   - Live preview A4, pilihan font ATS, validasi HP & Email, `Simpan` (`localStorage`), `Reset`, **Download PDF**, dan **Download DOCX**.
   - Tombol `✨ Bantu Tulis dengan AI` untuk **Profil Singkat** (`/api/ai-profile`) dan bullet points (`/api/ai-bullets`).
2. **Tab Review CV ATS**
   - Upload **`.pdf`** (`pdf.js`) atau **`.docx`** (`mammoth.js`) langsung di browser + kolom Target Posisi & Job Description (opsional).
   - Menghasilkan laporan lengkap format standar 6 bagian dengan **Export PDF** dan **Export Word (`.docx`)**.

## Cara Deploy & Update

1. **Cloudflare Worker (`ats-cv-maker-worker`)**: Ganti isi `worker.js` dengan versi terbaru → klik **Deploy**. Pastikan secret `GEMINI_API_KEY` dan variable `ALLOWED_ORIGIN` (`https://richifirdaus.github.io`) sudah terpasang.
2. **GitHub Pages (`richifirdaus/atscvmaker`)**: Upload `index.html` terbaru ke repo → otomatis live di `https://richifirdaus.github.io/atscvmaker/`.
