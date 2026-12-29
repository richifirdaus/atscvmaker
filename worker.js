/**
 * ATS CV Maker — Cloudflare Worker (ES Module)
 *
 * Environment Variables / Secrets (atur di Cloudflare Dashboard atau wrangler.toml):
 * - GEMINI_API_KEY (Secret, wajib): API key Google Gemini dari Google AI Studio.
 * - GEMINI_MODEL   (Var, opsional): default "gemini-2.5-flash".
 * - ALLOWED_ORIGIN (Var, opsional): default "*" (ganti ke domain produksi Anda untuk keamanan).
 * - MAX_USERS      (Var, opsional): default "100".
 *
 * KV Namespace Binding (opsional, untuk menyimpan counter pengguna terdaftar secara persisten):
 * - CV_STATS: binding KV namespace (key "registered_users").
 */

const DEFAULT_MODEL = "gemini-2.5-flash";
const DEFAULT_MAX_USERS = 100;
const KV_COUNT_KEY = "registered_users";
let memoryFallbackCount = 0;

function getCorsHeaders(request, env) {
  const allowedOrigin = env.ALLOWED_ORIGIN || "*";
  const requestOrigin = request.headers.get("Origin") || "";
  const origin =
    allowedOrigin === "*"
      ? "*"
      : allowedOrigin.split(",").map((s) => s.trim()).includes(requestOrigin)
      ? requestOrigin
      : allowedOrigin.split(",")[0].trim();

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

function buildGeminiPrompt(payload) {
  const typeLabel = payload.type === "organization" ? "pengalaman organisasi" : "pengalaman kerja";
  const role = String(payload.role || "").trim() || "(Posisi belum diisi)";
  const org = String(payload.organization || "").trim() || "(Instansi belum diisi)";
  const context = String(payload.context || "").trim();
  const existing = Array.isArray(payload.existingBullets)
    ? payload.existingBullets.map((b) => String(b || "").trim()).filter(Boolean)
    : [];

  return [
    "Kamu adalah seorang Recruiter & ATS CV Writer senior di Indonesia.",
    `Buatkan 4 bullet point profesional berbahasa Indonesia untuk bagian ${typeLabel} pada CV ATS-friendly.`,
    "",
    `Posisi: ${role}`,
    `Perusahaan/Organisasi: ${org}`,
    context ? `Konteks Proyek: ${context}` : "",
    existing.length > 0
      ? `Draft bullet saat ini (sempurnakan agar lebih kuat dan ATS-friendly):\n- ${existing.join("\n- ")}`
      : "Belum ada draft bullet. Buat berdasarkan posisi dan konteks di atas.",
    "",
    "Aturan WAJIB:",
    "1. Awali setiap bullet dengan kata kerja aktif yang kuat (mis. Mengelola, Merancang, Memverifikasi, Mengoptimalkan, Menyusun).",
    "2. Gunakan pendekatan formula XYZ (Mencapai X, diukur dengan Y, dengan melakukan Z).",
    "3. JANGAN mengarang angka palsu; jika data metrik belum ada di draft, gunakan placeholder singkat dalam tanda kurung siku seperti [angka] atau [output].",
    "4. JANGAN gunakan tanda em-dash (—).",
    "5. Ringkas, jelas, 1 kalimat per bullet (maksimal ~28 kata per bullet).",
    "6. Output HANYA JSON valid dengan format persis: {\"bullets\": [\"...\", \"...\", \"...\", \"...\"]}",
  ]
    .filter(Boolean)
    .join("\n");
}

function parseBulletsFromText(text) {
  const cleaned = String(text || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed.bullets)) {
      return parsed.bullets
        .map((item) => String(item || "").replace(/^[-•*]\s*/, "").replace(/—/g, "-").trim())
        .filter(Boolean)
        .slice(0, 6);
    }
    if (Array.isArray(parsed)) {
      return parsed
        .map((item) => String(item || "").replace(/^[-•*]\s*/, "").replace(/—/g, "-").trim())
        .filter(Boolean)
        .slice(0, 6);
    }
  } catch {
    // Fallback line-by-line parsing if model ignores JSON format
  }

  return cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\d.)\-•*]+\s*/, "").replace(/—/g, "-").trim())
    .filter((line) => line.length > 10 && !line.startsWith("{") && !line.startsWith("}"))
    .slice(0, 6);
}

async function handleAiBullets(request, env, corsHeaders) {
  if (!env.GEMINI_API_KEY) {
    return jsonResponse(
      { error: "GEMINI_API_KEY belum dikonfigurasi pada Cloudflare Worker." },
      500,
      corsHeaders
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Payload JSON tidak valid." }, 400, corsHeaders);
  }

  if (!body || typeof body !== "object") {
    return jsonResponse({ error: "Body request harus berupa objek JSON." }, 400, corsHeaders);
  }

  const hasContext =
    String(body.role || "").trim() ||
    String(body.organization || "").trim() ||
    String(body.context || "").trim() ||
    (Array.isArray(body.existingBullets) && body.existingBullets.some((b) => String(b || "").trim()));

  if (!hasContext) {
    return jsonResponse(
      { error: "Mohon isi minimal Posisi, Nama Perusahaan/Organisasi, atau draft bullet terlebih dahulu." },
      400,
      corsHeaders
    );
  }

  const model = (env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  const prompt = buildGeminiPrompt(body);

  let apiRes;
  try {
    apiRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.65,
          maxOutputTokens: 700,
          responseMimeType: "application/json",
        },
      }),
    });
  } catch (err) {
    return jsonResponse(
      { error: "Gagal terhubung ke Gemini API.", detail: String(err?.message || err) },
      502,
      corsHeaders
    );
  }

  if (!apiRes.ok) {
    const errText = await apiRes.text().catch(() => "");
    return jsonResponse(
      { error: `Gemini API mengembalikan status ${apiRes.status}.`, detail: errText.slice(0, 300) },
      502,
      corsHeaders
    );
  }

  const result = await apiRes.json();
  const candidateText =
    result?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  const bullets = parseBulletsFromText(candidateText);

  if (!bullets.length) {
    return jsonResponse(
      { error: "AI tidak menghasilkan bullet point yang valid. Silakan coba lagi." },
      502,
      corsHeaders
    );
  }

  return jsonResponse({ bullets, model }, 200, corsHeaders);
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

    if (
      request.method === "POST" &&
      (path === "/api/ai-bullets" || path === "/ai-bullets" || path === "/generate" || path === "/")
    ) {
      return handleAiBullets(request, env, corsHeaders);
    }

    if (request.method === "GET" && path === "/") {
      return jsonResponse({ ok: true, service: "ats-cv-maker-worker" }, 200, corsHeaders);
    }

    return jsonResponse({ error: "Endpoint tidak ditemukan." }, 404, corsHeaders);
  },
};
