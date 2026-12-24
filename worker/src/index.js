// Cloudflare Worker: Gemini Embedding (gemini-embedding-001) 専用の中継プロキシ
// - GEMINI_API_KEY は Cloudflare の Secret 環境変数に保存（ブラウザ・GitHub には一切出さない）
// - 許可された Origin からのリクエストのみ受付（CORS + Origin 検証）
// - embedContent のみに固定（生成チャット等への悪用を防止）
// - 同一クエリの埋め込み結果をエッジキャッシュして API 消費を節約

const MODEL = "gemini-embedding-001";
const MAX_QUERY_LEN = 200;
const CACHE_TTL_SEC = 60 * 60 * 24 * 7; // 7日間キャッシュ

function getAllowedOrigins(env) {
  const raw = env.ALLOWED_ORIGINS || "https://daisuke2204-boop.github.io";
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function corsHeaders(origin, allowed) {
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin && allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResp(obj, status, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowed = getAllowedOrigins(env);
    const cors = corsHeaders(origin, allowed);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResp({ ok: true, model: MODEL, key_configured: Boolean(env.GEMINI_API_KEY) }, 200, cors);
    }

    if (url.pathname !== "/embed" || request.method !== "POST") {
      return jsonResp({ error: "Not Found" }, 404, cors);
    }

    // 許可 Origin 以外からのアクセスを拒否
    if (!origin || !allowed.includes(origin)) {
      return jsonResp({ error: "Forbidden origin" }, 403, cors);
    }

    if (!env.GEMINI_API_KEY) {
      return jsonResp({ error: "Server API key is not configured" }, 500, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp({ error: "Invalid JSON" }, 400, cors);
    }

    const text = String(body?.text || "").trim();
    if (!text) {
      return jsonResp({ error: "text is required" }, 400, cors);
    }
    if (text.length > MAX_QUERY_LEN) {
      return jsonResp({ error: `Query too long (max ${MAX_QUERY_LEN} chars)` }, 400, cors);
    }

    // エッジキャッシュ確認（定番クエリは Gemini API を叩かずに即返す）
    const cacheKeyHash = await sha256Hex(`${MODEL}:${text}`);
    const cacheReq = new Request(`https://embed-cache.internal/${cacheKeyHash}`, { method: "GET" });
    const cache = caches.default;
    const cached = await cache.match(cacheReq);
    if (cached) {
      const data = await cached.text();
      return new Response(data, {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "HIT", ...cors },
      });
    }

    // Gemini Embedding API 呼び出し
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:embedContent`;
    let upstream;
    try {
      upstream = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          model: `models/${MODEL}`,
          content: { parts: [{ text }] },
          taskType: "RETRIEVAL_QUERY",
        }),
      });
    } catch (e) {
      return jsonResp({ error: `Upstream connection failed: ${e.message || e}` }, 502, cors);
    }

    if (!upstream.ok) {
      const errTxt = await upstream.text().catch(() => "");
      return jsonResp({ error: `Gemini API error (${upstream.status}): ${errTxt.slice(0, 120)}` }, upstream.status === 429 ? 429 : 502, cors);
    }

    const data = await upstream.json();
    const values = data?.embedding?.values;
    if (!Array.isArray(values) || !values.length) {
      return jsonResp({ error: "Invalid upstream response" }, 502, cors);
    }

    const outJson = JSON.stringify({ values });
    const cacheResp = new Response(outJson, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${CACHE_TTL_SEC}`,
      },
    });
    ctx.waitUntil(cache.put(cacheReq, cacheResp));

    return new Response(outJson, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "MISS", ...cors },
    });
  },
};
