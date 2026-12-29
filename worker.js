/**
 * ATS CV Maker & Review ATS — Cloudflare Worker (ES Module)
 *
 * Environment Variables / Secrets (Cloudflare Dashboard → Settings → Runtime variables and secrets):
 * - GEMINI_API_KEY          (Secret, wajib)    : API key Google Gemini dari Google AI Studio.
 * - GEMINI_MODEL            (Var, opsional)    : default "gemini-helium" (auto-fallback ke hydrogen/3.8-flash/3.5-flash-lite jika 404).
 * - ALLOWED_ORIGIN          (Var, opsional)    : default "*" (mis. "https://richifirdaus.github.io").
 * - MAX_USERS               (Var, opsional)    : default "100".
 * - ADMIN_KEY               (Secret, opsional) : Token admin untuk POST /api/reset-stats.
 *
 * KV Namespace Binding (opsional, untuk menyimpan counter pengguna terdaftar secara persisten):
 * - CV_STATS: binding KV namespace (key "registered_users").
 */

const DEFAULT_MODEL = "gemini-helium";
const FALLBACK_MODELS = ["gemini-helium", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"];
const DEFAULT_MAX_USERS = 100;
const KV_COUNT_KEY = "registered_users";
let memoryFallbackCount = 0;

function getCorsHeaders(request, env) {
  const allowedOrigin = env.ALLOWED_ORIGIN || "*";
  const requestOrigin = request.headers.get("Origin") || "";
  const list = allowedOrigin.split(",").map((s) => s.trim()).filter(Boolean);
  const origin =
    allowedOrigin === "*"
      ? "*"
      : list.includes(requestOrigin)
      ? requestOrigin
      : list[0] || "*";

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });
}

function normalizePhone62(raw) {
  let digits = String(raw || "").replace(/\D+/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) digits = "62" + digits.slice(1);
  else if (digits.startsWith("8")) digits = "62" + digits;
  return digits;
}

async function getUserCount(env) {
  const max = Math.max(1, parseInt(env.MAX_USERS || String(DEFAULT_MAX_USERS), 10) || DEFAULT_MAX_USERS);
  if (env.CV_STATS && typeof env.CV_STATS.get === "function") {
    const raw = await env.CV_STATS.get(KV_COUNT_KEY);
    const parsed = parseInt(raw || "0", 10);
    return { count: Number.isFinite(parsed) ? Math.min(parsed, max) : 0, max };
  }
  return { count: Math.min(memoryFallbackCount, max), max };
}

async function incrementUserCount(env) {
  const max = Math.max(1, parseInt(env.MAX_USERS || String(DEFAULT_MAX_USERS), 10) || DEFAULT_MAX_USERS);
  if (env.CV_STATS && typeof env.CV_STATS.get === "function") {
    const current = parseInt((await env.CV_STATS.get(KV_COUNT_KEY)) || "0", 10) || 0;
    const next = Math.min(current + 1, max);
    await env.CV_STATS.put(KV_COUNT_KEY, String(next));
    return { count: next, max };
  }
  memoryFallbackCount = Math.min(memoryFallbackCount + 1, max);
  return { count: memoryFallbackCount, max };
}

async function callGeminiJson(env, prompt, maxOutputTokens = 4096, temperature = 0.45) {
  if (!env.GEMINI_API_KEY) {
    throw { status: 500, message: "GEMINI_API_KEY belum dikonfigurasi pada Cloudflare Worker." };
  }

  const primary = (env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const candidates = [primary, ...FALLBACK_MODELS.filter((m) => m !== primary)];
  let lastError = null;

  for (const model of candidates) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

    let apiRes;
    try {
      apiRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens,
            responseMimeType: "application/json",
          },
        }),
      });
    } catch (err) {
      lastError = { status: 502, message: "Gagal terhubung ke Gemini API.", detail: String(err?.message || err) };
      continue;
    }

    if (apiRes.ok) {
      const result = await apiRes.json();
      const text = result?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      return { text, model };
    }

    const errText = await apiRes.text().catch(() => "");
    lastError = {
      status: 502,
      message: `Gemini API (${model}) mengembalikan status ${apiRes.status}.`,
      detail: errText.slice(0, 350),
    };

    // Jika bukan 404 (model tidak ditemukan/dipensiunkan), stop agar tidak membakar kuota
    if (apiRes.status !== 404) {
      throw lastError;
    }
  }

  throw lastError || { status: 502, message: "Tidak ada model Gemini yang merespons." };
}

function safeParseJson(text) {
  const cleaned = String(text || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

/* =========================================================
 * 1. AI BULLET WRITER
 * ========================================================= */
function buildBulletsPrompt(payload) {
  const typeLabel = payload.type === "organization" ? "pengalaman organisasi" : "pengalaman kerja";
  const role = String(payload.role || "").trim() || "(Posisi belum diisi)";
  const org = String(payload.organization || "").trim() || "(Instansi belum diisi)";
  const context = String(payload.context || "").trim();
  const targetRole = String(payload.targetRole || "").trim();
  const existing = Array.isArray(payload.existingBullets)
    ? payload.existingBullets.map((b) => String(b || "").trim()).filter(Boolean)
    : [];

  return [
    "Kamu adalah Senior Recruiter & Editor CV ATS Indonesia. Tugasmu merapikan dan mempertajam kalimat secara LANGSUNG berdasarkan fakta real kandidat, BUKAN menulis kalimat generik AI.",
    `Bagian: ${typeLabel}`,
    targetRole ? `Target Posisi yang Dilamar: ${targetRole}` : "",
    `Posisi/Peran: ${role}`,
    `Perusahaan/Organisasi/Penyelenggara: ${org}`,
    context ? `Konteks Proyek: ${context}` : "",
    existing.length > 0
      ? `Draft bullet real dari user (UBAH LANGSUNG kalimat ini agar lebih tajam, konkret, dan relevan dengan Target Posisi, TANPA menghapus fakta atau angka yang sudah ada):\n- ${existing.join("\n- ")}`
      : "User belum menulis draft. Buat maksimal 3-4 kerangka bullet yang realistis untuk peran & Target Posisi di atas, dengan slot capaian kosong agar user mengisi capaian realnya sendiri.",
    "",
    "Aturan WAJIB (ANTI-SLOP):",
    "1. Awali setiap bullet dengan kata kerja aktif konkret (mis. Menyusun, Mengelola, Memverifikasi, Menganalisis, Merancang, Menangani, Mengembangkan).",
    "2. Selaraskan diksi dan kata kunci dengan Target Posisi (jika diisi). Jangan gunakan bahasa berlebihan atau basa-basi.",
    "3. DILARANG memakai kata klise/slop seperti: 'bertanggung jawab atas', 'berdedikasi tinggi', 'dinamis', 'visioner', 'sinergi', 'holistik', 'proaktif dalam', 'secara signifikan', 'secara optimal', 'efektif dan efisien', 'berkontribusi besar'.",
    "4. DILARANG mengarang angka, persentase, tools, atau hasil yang tidak ditulis user. Biarkan user mengisi bagian capaian realnya dengan placeholder jelas di tanda kurung siku, contoh: [isi capaian/angka real, mis. 20 dokumen/hari atau turun 15%].",
    "5. Jika user sudah menulis draft berisi angka/fakta real, pertahankan angka tersebut apa adanya dan langsung perbaiki struktur kalimatnya (1 kalimat padat, maksimal ~26 kata per bullet).",
    "6. DILARANG memakai tanda em-dash (—).",
    '7. Output HANYA JSON valid: {"bullets": ["...", "...", "..."]}',
  ]
    .filter(Boolean)
    .join("\n");
}

function parseBulletsFromText(text) {
  try {
    const parsed = safeParseJson(text);
    const list = Array.isArray(parsed.bullets) ? parsed.bullets : Array.isArray(parsed) ? parsed : [];
    if (list.length) {
      return list
        .map((item) => String(item || "").replace(/^[-•*]\s*/, "").replace(/—/g, "-").trim())
        .filter(Boolean)
        .slice(0, 6);
    }
  } catch {
    // Fallback line-by-line
  }

  return String(text || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\d.)\-•*]+\s*/, "").replace(/—/g, "-").trim())
    .filter((line) => line.length > 10 && !line.startsWith("{") && !line.startsWith("}"))
    .slice(0, 6);
}

async function handleAiBullets(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Payload JSON tidak valid." }, 400, corsHeaders);
  }

  const hasContext =
    String(body?.role || "").trim() ||
    String(body?.organization || "").trim() ||
    String(body?.context || "").trim() ||
    (Array.isArray(body?.existingBullets) && body.existingBullets.some((b) => String(b || "").trim()));

  if (!hasContext) {
    return jsonResponse(
      { error: "Mohon isi minimal Posisi, Nama Perusahaan/Organisasi, atau draft bullet terlebih dahulu." },
      400,
      corsHeaders
    );
  }

  try {
    const { text, model } = await callGeminiJson(env, buildBulletsPrompt(body), 700, 0.35);
    const bullets = parseBulletsFromText(text);
    if (!bullets.length) {
      return jsonResponse({ error: "AI tidak menghasilkan bullet point yang valid." }, 502, corsHeaders);
    }
    return jsonResponse({ bullets, model }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse(
      { error: err.message || "Gagal memproses AI.", detail: err.detail || "" },
      err.status || 502,
      corsHeaders
    );
  }
}

/* =========================================================
 * 2. ATS CV REVIEW (Format Standar Laporan PDF)
 * ========================================================= */
function buildReviewPrompt({ cvText, targetRole, jobDescription }) {
  const safeCv = String(cvText || "").slice(0, 24000);
  const safeRole = String(targetRole || "").trim() || "(Tentukan 3 target role paling relevan dari isi CV kandidat)";
  const safeJd = String(jobDescription || "").trim().slice(0, 6000);

  return [
    "Kamu adalah Senior Recruiter & ATS Specialist Indonesia yang membuat LAPORAN REVIEW CV ATS profesional setara dokumen konsultasi 6 sampai 8 halaman.",
    "Hasil review HARUS SANGAT MENDALAM, SPESIFIK, TAJAM, dan MENGUTIP LANGSUNG isi CV kandidat (bukan saran umum/generik/AI slop).",
    "",
    `TARGET ROLE BENCHMARK: ${safeRole}`,
    safeJd ? `JOB DESCRIPTION PEMBANDING:\n${safeJd}` : "",
    "TEKS CV KANDIDAT:",
    safeCv,
    "",
    "ATURAN WAJIB (SANGAT KETAT):",
    "1. Gunakan bahasa Indonesia baku, tegas, objektif, dan profesional seperti rekruter senior yang membedah CV secara tatap muka.",
    "2. DILARANG memakai em-dash (—). Gunakan en-dash (–) khusus untuk rentang tanggal dan '-' atau ':' untuk jeda kalimat.",
    "3. DILARANG mengarang angka, persentase, tools, atau pengalaman baru yang tidak tertulis di CV kandidat. Pada contoh perbaikan bullet/profil, jika angka/hasil belum ada di CV, gunakan placeholder jelas: [isi angka/capaian real, mis. ...].",
    "4. DILARANG menulis jawaban pendek atau umum. Setiap parameter di tabel, setiap catatan rekruter, dan setiap bagian A sampai H harus mengutip teks/fakta/kesalahan nyata dari CV di atas.",
    "5. Evaluasi wajib memeriksa seluruh standar ATS praktis berikut:",
    "   - Struktur 1 kolom bersih, bullet (•) rapi, tanggal rata kanan 1 baris dengan format Bulan Tahun – Bulan Tahun (en-dash).",
    "   - Konsistensi bahasa (jangan campur judul bagian Inggris dengan isi Indonesia atau sebaliknya).",
    "   - Urutan bagian sesuai profil (fresh graduate: Pendidikan di atas Pengalaman; berpengalaman: Pengalaman di atas Pendidikan).",
    "   - Proyek kuliah/skripsi digabung rapi ke Pendidikan (atau bagian Proyek terpisah bila memang relevan kuat).",
    "   - Bedakan jelas Sertifikasi resmi (BNSP, TOEIC, lisensi profesi) dari Pelatihan/Bootcamp/Course.",
    "   - Keahlian/Skills paling bawah, dipisah koma, dikelompokkan rapi (tanpa level subjektif seperti 'Intermediate'/'Fluent' atau progress bar).",
    "   - Metadata & kebersihan teks: hilangkan label mentah ('E-mail:', 'Portofolio:', 'No. HP:', '(certificate)', '.pdf'), pastikan portofolio berupa URL lengkap (https://...), cek typo, kapitalisasi, dan tanda baca.",
    "   - Gunakan metode ringkasan profil yang paling cocok (M-T-I, C-P-V, P-A-V, atau B-T-V) dan sebutkan alasannya.",
    "   - Pada Bagian E (Pengalaman Kerja/Magang), TULIS ULANG bullet real dari SETIAP pengalaman utama kandidat menggunakan formula XYZ / CAR-PAR / WHO secara lengkap (bukan cuma 1 contoh).",
    "   - Pada Bagian F (Pengalaman Organisasi), tulis ulang contoh bullet real dari organisasi kandidat bila ada di CV (bila tidak ada di CV, jelaskan apakah perlu ditambahkan atau cukup dihilangkan).",
    "",
    "Output WAJIB berupa JSON valid dengan skema PERSIS berikut:",
    JSON.stringify({
      candidateName: "Nama lengkap kandidat dari CV",
      experienceSummary: "Ringkasan mendalam 2-3 kalimat tentang latar belakang, durasi pengalaman, bidang utama, dan kecocokan awal dengan target role.",
      targetRoleBenchmark: "Posisi 1 / Posisi 2 / Posisi 3 (Level, mis. Fresh Graduate / Entry-Level / Mid-Level)",
      overallScore: 76,
      parameters: [
        { name: "1. Resume Parsing & Struktur", score: 75, analysis: "Analisis teknis mendalam 2-4 kalimat yang mengutip kondisi nyata struktur/format/bullet/tanggal dari CV." },
        { name: "2. Kesesuaian Pendidikan & Urutan", score: 78, analysis: "Analisis teknis mendalam 2-4 kalimat tentang jurusan, IPK/proyek akademik, dan ketepatan urutan bagian." },
        { name: "3. Kecocokan Skills & Keywords", score: 72, analysis: "Analisis teknis mendalam 2-4 kalimat membandingkan kata kunci di CV vs standar Target Role/JD (sebutkan kata kunci yang sudah ada dan yang hilang)." },
        { name: "4. Relevansi Pengalaman & Metrik", score: 78, analysis: "Analisis teknis mendalam 2-4 kalimat tentang kekuatan bullet, kata kerja aktif, dan ada/tidaknya metrik kuantitatif nyata." },
        { name: "5. Kelengkapan Metadata & Kebersihan Teks", score: 77, analysis: "Analisis teknis mendalam 2-4 kalimat tentang header, kontak, format link, label mentah, typo, dan konsistensi bahasa." },
      ],
      disclaimer:
        "Catatan: Skor di atas merupakan simulasi perhitungan bobot berdasarkan cara kerja algoritma parsing dan rekomendasi kandidat pada sistem ATS (yang menilai kesesuaian jurusan, kepadatan kata kunci teknis, konsistensi bahasa, dan struktur klasifikasi pengalaman), bukan hasil dari aplikasi ATS tertentu.",
      recruiterNotes: [
        { title: "Kekuatan Utama yang Menjual", detail: "Penjelasan konkret 2-3 kalimat mengutip pengalaman/skill/capaian asli kandidat yang paling menarik bagi hiring manager." },
        { title: "Celah Terbesar yang Menurunkan Skor", detail: "Penjelasan konkret 2-3 kalimat tentang kekurangan paling krusial di CV (mis. kurang metrik, bahasa campur, atau keyword kurang)." },
        { title: "Persepsi Pertama Rekruter (6 Detik Pertama)", detail: "Penjelasan jujur bagaimana mata rekruter membaca 1/3 halaman atas CV ini saat screening cepat." },
        { title: "Penyesuaian Strategis untuk Target Role", detail: "Penjelasan konkret hal apa yang perlu ditonjolkan atau diringkas agar posisi kandidat lebih kuat dibanding pelamar lain." },
      ],
      sectionReviews: [
        {
          code: "A",
          title: "Tampilan Visual & Keterbacaan ATS",
          currentCondition: "Uraian detail kondisi tata letak, kolom, konsistensi heading, bullet, dan format tanggal yang terbaca dari teks CV.",
          requiredFix: "Daftar langkah perbaikan wajib yang spesifik dan bisa langsung dieksekusi (pisahkan tiap poin dengan \n).",
          exampleTitle: "Contoh Perbaikan Tata Letak & Format Tanggal:",
          exampleContent: "Contoh nyata multi-baris siap pakai sesuai isi CV kandidat...",
          smallCheck: "Cek detail kecil seperti konsistensi spasi, em-dash, en-dash tanggal, font, atau halaman berlebih.",
        },
      ],
      keywordCategories: [
        { category: "Kompetensi Inti / Hard Skills", keywords: ["Keyword 1", "Keyword 2", "Keyword 3", "Keyword 4", "Keyword 5", "Keyword 6"] },
        { category: "Tools / Software / Platform", keywords: ["Tool 1", "Tool 2", "Tool 3", "Tool 4", "Tool 5"] },
        { category: "Metodologi / Proses / Regulasi", keywords: ["Proses 1", "Proses 2", "Proses 3", "Proses 4", "Proses 5"] },
        { category: "Istilah Teknis & Industri (JD Match)", keywords: ["Istilah 1", "Istilah 2", "Istilah 3", "Istilah 4", "Istilah 5"] },
      ],
      recommendedOrder: [
        "Header (Nama Lengkap, Tagline Maks. 3 Target Role, Kota & Provinsi | No. HP | Email | LinkedIn | Link Portofolio)",
        "Ringkasan Profil",
        "...",
      ],
      prioritySteps: [
        { title: "Langkah Prioritas 1 (Dampak Tertinggi)", detail: "Instruksi aksi konkret 2-3 kalimat tentang bagian pertama yang wajib langsung diubah hari ini." },
        { title: "Langkah Prioritas 2 (Penguatan Isi & Metrik)", detail: "Instruksi aksi konkret 2-3 kalimat tentang penambahan metrik/keyword sesuai Target Role." },
        { title: "Langkah Prioritas 3 (Polesan Akhir & Kebersihan ATS)", detail: "Instruksi aksi konkret 2-3 kalimat tentang pengecekan akhir format, link aktif, bahasa, dan ekspor PDF." },
      ],
      extractedCandidate: {
        nama: "Nama Lengkap",
        kota: "Kota, Provinsi",
        noTelp: "08...",
        email: "email@domain.com",
        pendidikan: "S1 / D3 Jurusan",
        universitas: "Nama Universitas",
        pekerjaan: "Posisi / Pengalaman terakhir",
        statusSaatIni: "Open to Work",
      },
    }),
    "",
    "WAJIB sertakan SEMUA 8 bagian di `sectionReviews` secara lengkap dan mendalam (JANGAN dilewati satu pun):",
    "- A: Tampilan Visual & Keterbacaan ATS",
    "- B: Header / Data Diri",
    "- C: Ringkasan Profil (cantumkan 1 contoh paragraf rewrite siap pakai lengkap sesuai rumus M-T-I / C-P-V / P-A-V / B-T-V)",
    "- D: Pendidikan (cantumkan contoh format rapi + penggabungan IPK/Skripsi/Proyek Akademik jika ada)",
    "- E: Pengalaman Kerja / Magang (bedah dan rewrite bullet real dari SETIAP posisi kerja utama kandidat, beri tanda [isi angka/capaian real] bila belum ada angkanya)",
    "- F: Pengalaman Organisasi (bedah dan rewrite bullet real organisasi kandidat bila ada)",
    "- G: Pelatihan / Sertifikasi (pisahkan Sertifikasi resmi vs Pelatihan/Bootcamp, cantumkan contoh penulisan rapi)",
    "- H: Keahlian / Skills (kelompokkan rapi, dipisah koma, tanpa level subjektif)",
    "Pastikan `overallScore` mendekati rata-rata dari 5 parameter `parameters[].score`.",
  ]
    .filter(Boolean)
    .join("\n");
}

function sanitizeReviewResult(raw) {
  const num = (v, fallback = 75) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : fallback;
  };
  const params = Array.isArray(raw?.parameters) ? raw.parameters.slice(0, 5) : [];
  const avg =
    params.length > 0
      ? Math.round(params.reduce((acc, p) => acc + num(p?.score, 75), 0) / params.length)
      : num(raw?.overallScore, 75);

  return {
    candidateName: String(raw?.candidateName || "Kandidat").trim(),
    experienceSummary: String(raw?.experienceSummary || "").trim(),
    targetRoleBenchmark: String(raw?.targetRoleBenchmark || "").trim(),
    overallScore: num(raw?.overallScore, avg),
    parameters: params.map((p, i) => ({
      name: String(p?.name || `${i + 1}. Parameter ATS`).trim(),
      score: num(p?.score, 75),
      analysis: String(p?.analysis || "").trim(),
    })),
    disclaimer:
      String(raw?.disclaimer || "").trim() ||
      "Catatan: Skor di atas merupakan simulasi perhitungan bobot berdasarkan cara kerja algoritma parsing dan rekomendasi kandidat pada sistem ATS, bukan hasil dari aplikasi ATS tertentu.",
    recruiterNotes: (Array.isArray(raw?.recruiterNotes) ? raw.recruiterNotes : []).map((n) => ({
      title: String(n?.title || "Catatan").trim(),
      detail: String(n?.detail || "").trim(),
    })),
    sectionReviews: (Array.isArray(raw?.sectionReviews) ? raw.sectionReviews : []).map((s, idx) => ({
      code: String(s?.code || String.fromCharCode(65 + idx)).trim(),
      title: String(s?.title || "").trim(),
      currentCondition: String(s?.currentCondition || "").trim(),
      requiredFix: String(s?.requiredFix || "").trim(),
      exampleTitle: String(s?.exampleTitle || "Contoh Perbaikan:").trim(),
      exampleContent: String(s?.exampleContent || "").replace(/—/g, "-").trim(),
      smallCheck: String(s?.smallCheck || "").trim(),
    })),
    keywordCategories: (Array.isArray(raw?.keywordCategories) ? raw.keywordCategories : []).map((k) => ({
      category: String(k?.category || "Kategori").trim(),
      keywords: Array.isArray(k?.keywords)
        ? k.keywords.map((w) => String(w || "").trim()).filter(Boolean)
        : [],
    })),
    recommendedOrder: (Array.isArray(raw?.recommendedOrder) ? raw.recommendedOrder : [])
      .map((item) => String(item || "").trim())
      .filter(Boolean),
    prioritySteps: (Array.isArray(raw?.prioritySteps) ? raw.prioritySteps : []).map((p) => ({
      title: String(p?.title || "").trim(),
      detail: String(p?.detail || "").trim(),
    })),
    extractedCandidate: {
      nama: String(raw?.extractedCandidate?.nama || raw?.candidateName || "").trim(),
      kota: String(raw?.extractedCandidate?.kota || "").trim(),
      noTelp: normalizePhone62(raw?.extractedCandidate?.noTelp || ""),
      email: String(raw?.extractedCandidate?.email || "").trim().toLowerCase(),
      pendidikan: String(raw?.extractedCandidate?.pendidikan || "").trim(),
      universitas: String(raw?.extractedCandidate?.universitas || "").trim(),
      pekerjaan: String(raw?.extractedCandidate?.pekerjaan || "").trim(),
      statusSaatIni: String(raw?.extractedCandidate?.statusSaatIni || "Open to Work").trim(),
    },
  };
}

function buildProfilePrompt(body) {
  const tagline = String(body?.tagline || "").trim();
  const education = String(body?.education || "").trim();
  const city = String(body?.city || "").trim();
  const experiences = Array.isArray(body?.experiences) ? body.experiences.filter(Boolean).join("; ") : "";
  const organizations = Array.isArray(body?.organizations) ? body.organizations.filter(Boolean).join("; ") : "";
  const skills = Array.isArray(body?.skills) ? body.skills.filter(Boolean).join(", ") : "";
  const existingProfile = String(body?.existingProfile || "").trim();

  return [
    "Kamu adalah Senior Recruiter & Editor CV ATS Indonesia. Ubah atau susun 1 paragraf Profil Singkat (Summary) berbahasa Indonesia secara LANGSUNG, padat, dan bebas kalimat klise AI.",
    tagline ? `Target Posisi / Tagline: ${tagline}` : "",
    city ? `Domisili: ${city}` : "",
    education ? `Pendidikan: ${education}` : "",
    experiences ? `Pengalaman Kerja Real: ${experiences}` : "",
    organizations ? `Pengalaman Organisasi Real: ${organizations}` : "",
    skills ? `Keahlian Real: ${skills}` : "",
    existingProfile
      ? `Draft profil real dari user (UBAH LANGSUNG kalimat ini agar lebih tajam, konkret, dan relevan dengan Target Posisi, pertahankan semua fakta/angka asli):\n${existingProfile}`
      : "User belum menulis draft. Susun ringkasan langsung dari fakta real di atas dan arahkan ke Target Posisi.",
    "",
    "Aturan WAJIB (ANTI-SLOP):",
    "1. Panjang 2 sampai 4 kalimat padat dalam 1 paragraf utuh (~45-75 kata).",
    "2. Tanpa kata 'Saya' atau 'Aku' di awal kalimat; langsung mulai dari latar belakang/peran yang relevan dengan Target Posisi.",
    "3. DILARANG memakai klise/slop seperti: 'berdedikasi tinggi', 'pekerja keras', 'semangat belajar tinggi', 'mampu bekerja individu maupun tim', 'dinamis', 'visioner', 'berorientasi pada hasil' (tanpa bukti), 'berkontribusi secara signifikan', 'sinergi', 'holistik'.",
    "4. DILARANG mengarang angka, pengalaman, tools, atau capaian baru. Jika user belum menuliskan capaian real, sisipkan 1 slot singkat agar user mengisinya sendiri: [isi capaian real, mis. hasil proyek/angka].",
    "5. DILARANG menggunakan tanda em-dash (—).",
    '6. Output HANYA JSON valid: {"profile": "..."}',
  ].filter(Boolean).join("\n");
}

async function handleAiProfile(request, env, corsHeaders) {
  if (!env.GEMINI_API_KEY) {
    return jsonResponse({ error: "GEMINI_API_KEY belum dikonfigurasi di Cloudflare Secret." }, 500, corsHeaders);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Body JSON tidak valid." }, 400, corsHeaders);
  }
  const hasContext =
    String(body?.tagline || "").trim() ||
    String(body?.education || "").trim() ||
    String(body?.existingProfile || "").trim() ||
    (Array.isArray(body?.experiences) && body.experiences.length) ||
    (Array.isArray(body?.organizations) && body.organizations.length);

  if (!hasContext) {
    return jsonResponse(
      { error: "Mohon isi minimal Tagline, Pendidikan, Pengalaman, atau draft Profil Singkat terlebih dahulu." },
      400,
      corsHeaders
    );
  }

  try {
    const { text, model } = await callGeminiJson(env, buildProfilePrompt(body), 500, 0.35);
    const cleaned = String(text || "").replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    const parsed = JSON.parse(cleaned);
    const profile = String(parsed?.profile || "").replace(/\u2014/g, ", ").trim();
    if (!profile) {
      return jsonResponse({ error: "AI tidak menghasilkan profil singkat yang valid." }, 502, corsHeaders);
    }
    return jsonResponse({ profile, model }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse(
      { error: err.message || "Gagal memproses AI profil singkat.", detail: err.detail || "" },
      err.status || 502,
      corsHeaders
    );
  }
}

async function handleReviewCv(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Payload JSON tidak valid." }, 400, corsHeaders);
  }

  const cvText = String(body?.cvText || "").trim();
  if (cvText.length < 80) {
    return jsonResponse(
      { error: "Teks CV terlalu pendek atau gagal dibaca. Pastikan file PDF/DOCX berisi teks yang bisa diseleksi (bukan scan gambar)." },
      400,
      corsHeaders
    );
  }

  try {
    const { text, model } = await callGeminiJson(
      env,
      buildReviewPrompt({
        cvText,
        targetRole: body?.targetRole,
        jobDescription: body?.jobDescription,
      }),
      16384,
      0.35
    );

    const parsed = safeParseJson(text);
    const report = sanitizeReviewResult(parsed);

    return jsonResponse({ report, model }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse(
      { error: err.message || "Gagal menganalisis CV.", detail: err.detail || "" },
      err.status || 502,
      corsHeaders
    );
  }
}

export default {
  async fetch(request, env) {
    const corsHeaders = getCorsHeaders(request, env);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET" && (path === "/api/stats" || path === "/stats")) {
      const stats = await getUserCount(env);
      return jsonResponse(stats, 200, corsHeaders);
    }

    if (request.method === "POST" && (path === "/api/register" || path === "/register")) {
      const stats = await incrementUserCount(env);
      return jsonResponse(stats, 200, corsHeaders);
    }

    if (request.method === "POST" && (path === "/api/reset-stats" || path === "/reset-stats")) {
      if (!env.ADMIN_KEY || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_KEY}`) {
        return jsonResponse({ error: "Unauthorized" }, 401, corsHeaders);
      }
      memoryFallbackCount = 0;
      if (env.CV_STATS && typeof env.CV_STATS.put === "function") {
        await env.CV_STATS.put(KV_COUNT_KEY, "0");
      }
      const stats = await getUserCount(env);
      return jsonResponse({ reset: true, ...stats }, 200, corsHeaders);
    }

    if (request.method === "POST" && (path === "/api/ai-profile" || path === "/ai-profile")) {
      return handleAiProfile(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/api/review-cv" || path === "/review-cv")) {
      return handleReviewCv(request, env, corsHeaders);
    }

    if (
      request.method === "POST" &&
      (path === "/api/ai-bullets" || path === "/ai-bullets" || path === "/generate" || path === "/")
    ) {
      return handleAiBullets(request, env, corsHeaders);
    }

    if (request.method === "GET" && path === "/") {
      return jsonResponse(
        { ok: true, service: "ats-cv-maker-worker", endpoints: ["/api/stats", "/api/ai-bullets", "/api/ai-profile", "/api/review-cv"] },
        200,
        corsHeaders
      );
    }

    return jsonResponse({ error: "Endpoint tidak ditemukan." }, 404, corsHeaders);
  },
};
