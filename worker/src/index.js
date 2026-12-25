// Cloudflare Worker: Claude Messages API を使った取説検索（節選定）プロキシ
// - ANTHROPIC_API_KEY は Cloudflare の Secret 環境変数に保存（ブラウザ・GitHub には一切出さない）
// - 生成AIの回答文は作らず、該当する取扱説明書の節ID一覧とハイライト語のみJSONで返す
// - Prompt Caching (cache_control: ephemeral) + Cloudflare Edge Cache で高速・低コスト
// - 許可された Origin からのリクエストのみ受付（CORS + Origin 検証）

const DEFAULT_MODEL = "claude-haiku-5-5";
const FALLBACK_MODEL = "claude-haiku-4-5";
const DEFAULT_SECTIONS_URL = "https://daisuke2204-boop.github.io/nanowin-manual-search/data/sections.json";
const MAX_QUERY_LEN = 200;
const RESULT_CACHE_TTL_SEC = 60 * 60 * 24 * 7; // 検索結果 7日間キャッシュ
const CATALOG_TTL_MS = 1000 * 60 * 10;         // 取説カタログ 10分間メモリキャッシュ

let catalogMemo = { url: "", fetchedAt: 0, text: "", validIds: null, lineById: null };

function getAllowedOrigins(env) {
  const raw = env.ALLOWED_ORIGINS || "https://daisuke2204-boop.github.io";
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function corsHeaders(origin, allowed) {
  const headers = {
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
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

async function loadCatalog(sectionsUrl) {
  const now = Date.now();
  if (catalogMemo.url === sectionsUrl && catalogMemo.text && (now - catalogMemo.fetchedAt) < CATALOG_TTL_MS) {
    return catalogMemo;
  }
  const resp = await fetch(sectionsUrl, { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!resp.ok) {
    throw new Error(`Failed to fetch sections catalog (${resp.status})`);
  }
  const sections = await resp.json();
  const validIds = new Set();
  const lineById = new Map();
  const lines = [];
  for (const s of sections) {
    validIds.add(s.id);
    lineById.set(s.id, s.line || "");
    const heading = [...(s.path || []), s.title].filter(Boolean).join(" > ");
    const cleanText = String(s.text || "").replace(/\r?\n+/g, " ").trim();
    lines.push(`[${s.id}] (${s.line} / ${s.doc} / p.${s.printed_page}) ${heading}\n${cleanText}`);
  }
  catalogMemo = {
    url: sectionsUrl,
    fetchedAt: now,
    text: lines.join("\n---\n"),
    validIds,
    lineById,
  };
  return catalogMemo;
}

function parseClaudeJson(rawText) {
  const trimmed = String(rawText || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("Claude response did not contain JSON: " + trimmed.slice(0, 100));
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

async function callClaude({ apiKey, model, catalogText, query, line, topK }) {
  const systemPrompt = [
    "あなたは自動車整備用スキャンツール「nanoWIN」取扱説明書の検索エンジンです。",
    "ユーザーの質問・症状・やりたいこと・画面メッセージに最も関連する節を、提供された取扱説明書一覧から関連度の高い順に最大" + topK + "件選んでください。",
    "制約:",
    "- 回答文や説明文は一切書かないでください。",
    "- 必ず以下のJSON形式のみを出力してください: {\"ids\":[\"節ID1\",\"節ID2\"],\"terms\":[\"原文内の強調語1\",\"強調語2\"]}",
    "- ids には必ず一覧に実在する [節ID] の文字列のみを入れてください（最大" + topK + "件、関連度順）。",
    "- 該当がまったく無い場合のみ ids を空配列にしてください。",
    "- terms には、選ばれた原文中でハイライトすべき重要な単語・フレーズを3〜8個入れてください。",
  ].join("\n");

  const lineNote = line ? `\n対象系統の絞り込み: 「${line}」に該当する節のみから選んでください。` : "";
  const userMsg = `次の検索クエリに該当する節IDを最大${topK}件選んでJSONのみで返してください。${lineNote}\n<query>${query}</query>`;

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      system: [
        { type: "text", text: systemPrompt },
        { type: "text", text: "=== 取扱説明書 全節一覧 ===\n" + catalogText, cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: userMsg }],
    }),
  });
  return resp;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowed = getAllowedOrigins(env);
    const cors = corsHeaders(origin, allowed);
    const model = (env.CLAUDE_MODEL || DEFAULT_MODEL).trim();
    const sectionsUrl = (env.SECTIONS_URL || DEFAULT_SECTIONS_URL).trim();

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResp({
        ok: true,
        provider: "anthropic",
        model,
        key_configured: Boolean(env.ANTHROPIC_API_KEY),
      }, 200, cors);
    }

    if (url.pathname !== "/search" || request.method !== "POST") {
      return jsonResp({ error: "Not Found" }, 404, cors);
    }

    if (!origin || !allowed.includes(origin)) {
      return jsonResp({ error: "Forbidden origin" }, 403, cors);
    }

    if (!env.ANTHROPIC_API_KEY) {
      return jsonResp({ error: "ANTHROPIC_API_KEY is not configured on Worker" }, 500, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp({ error: "Invalid JSON" }, 400, cors);
    }

    const query = String(body?.query || body?.text || "").trim();
    const line = String(body?.line || "").trim();
    const topK = Math.min(Math.max(parseInt(body?.top_k || "10", 10) || 10, 1), 15);

    if (!query) {
      return jsonResp({ error: "query is required" }, 400, cors);
    }
    if (query.length > MAX_QUERY_LEN) {
      return jsonResp({ error: `Query too long (max ${MAX_QUERY_LEN} chars)` }, 400, cors);
    }

    // エッジキャッシュ確認
    const cacheKeyHash = await sha256Hex(`v2:${model}:${line}:${topK}:${query}`);
    const cacheReq = new Request(`https://claude-search-cache.internal/${cacheKeyHash}`, { method: "GET" });
    const cache = caches.default;
    const cached = await cache.match(cacheReq);
    if (cached) {
      const data = await cached.text();
      return new Response(data, {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "HIT", ...cors },
      });
    }

    let catalog;
    try {
      catalog = await loadCatalog(sectionsUrl);
    } catch (e) {
      return jsonResp({ error: e.message || String(e) }, 502, cors);
    }

    let usedModel = model;
    let upstream;
    try {
      upstream = await callClaude({ apiKey: env.ANTHROPIC_API_KEY, model: usedModel, catalogText: catalog.text, query, line, topK });
      if (upstream.status === 404 && usedModel !== FALLBACK_MODEL) {
        usedModel = FALLBACK_MODEL;
        upstream = await callClaude({ apiKey: env.ANTHROPIC_API_KEY, model: usedModel, catalogText: catalog.text, query, line, topK });
      }
    } catch (e) {
      return jsonResp({ error: `Anthropic API connection failed: ${e.message || e}` }, 502, cors);
    }

    if (!upstream.ok) {
      const errTxt = await upstream.text().catch(() => "");
      const st = upstream.status === 429 ? 429 : (upstream.status === 401 || upstream.status === 403 ? 502 : 502);
      return jsonResp({ error: `Claude API error (${upstream.status}): ${errTxt.slice(0, 160)}` }, st, cors);
    }

    let parsed;
    try {
      const respJson = await upstream.json();
      const blocks = Array.isArray(respJson.content) ? respJson.content : [];
      const textBlock = blocks.filter(b => b.type === "text").map(b => b.text || "").join("\n");
      if (!textBlock.trim()) {
        const types = blocks.map(b => b.type).join(",");
        throw new Error(`No text block (stop=${respJson.stop_reason}, blocks=${types})`);
      }
      parsed = parseClaudeJson(textBlock);
    } catch (e) {
      return jsonResp({ error: `Failed to parse Claude response: ${e.message || e}` }, 502, cors);
    }

    // 実在する節ID（＋系統フィルタ一致）のみに厳密サニタイズ
    const seen = new Set();
    const ids = [];
    for (const rawId of (Array.isArray(parsed.ids) ? parsed.ids : [])) {
      const id = String(rawId || "").trim();
      if (!id || seen.has(id) || !catalog.validIds.has(id)) continue;
      if (line && catalog.lineById.get(id) !== line) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= topK) break;
    }

    const terms = (Array.isArray(parsed.terms) ? parsed.terms : [])
      .map(t => String(t || "").trim())
      .filter(t => t.length >= 2 && t.length <= 30)
      .slice(0, 10);

    const outJson = JSON.stringify({ ids, terms, model: usedModel });
    const cacheResp = new Response(outJson, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${RESULT_CACHE_TTL_SEC}`,
      },
    });
    ctx.waitUntil(cache.put(cacheReq, cacheResp));

    return new Response(outJson, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "X-Cache": "MISS", ...cors },
    });
  },
};
