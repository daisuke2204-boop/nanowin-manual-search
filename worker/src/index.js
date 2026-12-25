// Cloudflare Worker:
// 1) POST /search          … Claude Messages API を使った取説検索（節選定）プロキシ
// 2) POST /log             … 検索・確認アクションのログを Cloudflare D1 に記録
// 3) GET  /admin/logs      … 管理画面用ログ集計＆タイムラインAPI（X-Admin-Token 必須）
// 4) GET  /admin/export.csv… CSV エクスポート（UTF-8 BOM付、X-Admin-Token 必須）
// 5) GET  /health          … ヘルスチェック

const DEFAULT_MODEL = "claude-haiku-5-5";
const FALLBACK_MODEL = "claude-haiku-4-5";
const DEFAULT_SECTIONS_URL = "https://daisuke2204-boop.github.io/nanowin-manual-search/data/sections.json";
const MAX_QUERY_LEN = 200;
const RESULT_CACHE_TTL_SEC = 60 * 60 * 24 * 7;
const CATALOG_TTL_MS = 1000 * 60 * 10;

let catalogMemo = { url: "", fetchedAt: 0, text: "", validIds: null, lineById: null };

function getAllowedOrigins(env) {
  const raw = env.ALLOWED_ORIGINS || "https://daisuke2204-boop.github.io";
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function corsHeaders(origin, allowed) {
  const headers = {
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token",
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

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function clip(v, maxLen) {
  return String(v ?? "").trim().slice(0, maxLen);
}

function toJstString(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().replace("T", " ").slice(0, 19);
}

function csvCell(v) {
  let s = String(v ?? "").replace(/\r?\n/g, " ");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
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

  return fetch("https://api.anthropic.com/v1/messages", {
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
}

// ---------- ログ書き込み (POST /log) ----------
async function handleLog(request, env, cors) {
  if (!env.DB) return jsonResp({ error: "D1 database is not configured" }, 503, cors);
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: "Invalid JSON" }, 400, cors);
  }
  const type = clip(body?.type, 16);
  const now = new Date().toISOString();
  const sessionId = clip(body?.session_id || "anon", 64);
  const tab = body?.tab === "compat" ? "compat" : "manual";

  try {
    if (type === "search") {
      const id = clip(body?.id || crypto.randomUUID(), 64);
      const query = clip(body?.query, MAX_QUERY_LEN);
      if (!query) return jsonResp({ error: "query is required" }, 400, cors);
      const mode = clip(body?.mode || "unknown", 32);
      const line = clip(body?.line || "", 32);
      const resultCount = Math.max(0, Math.min(10000, parseInt(body?.result_count ?? 0, 10) || 0));
      const elapsedMs = Math.max(0, Math.min(600000, parseInt(body?.elapsed_ms ?? 0, 10) || 0));
      const cacheHit = clip(body?.cache_hit || "", 16);
      const rawTop = Array.isArray(body?.top_results) ? body.top_results.slice(0, 5) : [];
      const topResults = rawTop.map(x => ({
        id: clip(x?.id || "", 64),
        label: clip(x?.label || x?.title || "", 160),
        doc: clip(x?.doc || "", 80),
        page: clip(x?.page ?? "", 20),
      }));

      await env.DB.prepare(
        `INSERT OR IGNORE INTO search_logs
         (id, created_at, session_id, tab, mode, line, query, result_count, top_results, elapsed_ms, cache_hit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id, now, sessionId, tab, mode, line, query, resultCount, JSON.stringify(topResults), elapsedMs, cacheHit
      ).run();
      return jsonResp({ ok: true, id }, 200, cors);
    }

    if (type === "click") {
      const searchId = clip(body?.search_id || "", 64);
      const allowedActions = new Set(["open_section", "open_pdf", "open_compat_source", "open_compat_pdf"]);
      const action = allowedActions.has(body?.action) ? body.action : "open_section";
      const rankNum = body?.rank === null || body?.rank === undefined || body?.rank === ""
        ? null
        : Math.max(1, Math.min(100, parseInt(body.rank, 10) || 1));
      const itemId = clip(body?.item_id || "", 100);
      const itemLabel = clip(body?.item_label || "", 200);
      const query = clip(body?.query || "", MAX_QUERY_LEN);

      await env.DB.prepare(
        `INSERT INTO click_logs
         (created_at, session_id, search_id, tab, action, rank, item_id, item_label, query)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(now, sessionId, searchId, tab, action, rankNum, itemId, itemLabel, query).run();
      return jsonResp({ ok: true }, 200, cors);
    }

    return jsonResp({ error: "Invalid log type" }, 400, cors);
  } catch (e) {
    return jsonResp({ error: `Log write failed: ${e.message || e}` }, 500, cors);
  }
}

// ---------- 管理画面用認証 & クエリ ----------
function checkAdminAuth(request, env, cors) {
  if (!env.DB) return jsonResp({ error: "D1 database is not configured" }, 503, cors);
  if (!env.ADMIN_TOKEN) return jsonResp({ error: "ADMIN_TOKEN is not configured on Worker" }, 503, cors);
  const token = request.headers.get("X-Admin-Token") || "";
  if (!timingSafeEqual(token, env.ADMIN_TOKEN)) {
    return jsonResp({ error: "管理パスワードが正しくありません" }, 401, cors);
  }
  return null;
}

function buildFilterWhere(url) {
  const daysRaw = parseInt(url.searchParams.get("days") ?? "30", 10);
  const days = Number.isNaN(daysRaw) ? 30 : Math.max(0, Math.min(365, daysRaw));
  const tab = url.searchParams.get("tab") || "";
  const q = clip(url.searchParams.get("q") || "", 100);

  const clauses = [];
  const params = [];
  if (days > 0) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    clauses.push("s.created_at >= ?");
    params.push(since);
  }
  if (tab === "manual" || tab === "compat") {
    clauses.push("s.tab = ?");
    params.push(tab);
  }
  if (q) {
    clauses.push("s.query LIKE ?");
    params.push(`%${q}%`);
  }
  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  return { where, params, days, tab, q };
}

async function handleAdminLogs(request, env, url, cors) {
  const authErr = checkAdminAuth(request, env, cors);
  if (authErr) return authErr;

  const { where, params, days, tab, q } = buildFilterWhere(url);
  const limit = Math.max(10, Math.min(500, parseInt(url.searchParams.get("limit") || "200", 10) || 200));

  try {
    // 1) 検索一覧（対象期間内、最大 limit 件）
    const recentRes = await env.DB.prepare(
      `SELECT s.id, s.created_at, s.session_id, s.tab, s.mode, s.line, s.query,
              s.result_count, s.top_results, s.elapsed_ms, s.cache_hit
       FROM search_logs s
       ${where}
       ORDER BY s.created_at DESC
       LIMIT ?`
    ).bind(...params, limit).all();
    const recentRows = recentRes.results || [];

    // 2) 該当検索に紐づくクリック一覧を取得
    const clicksBySearch = new Map();
    if (recentRows.length) {
      const oldest = recentRows[recentRows.length - 1].created_at;
      const clicksRes = await env.DB.prepare(
        `SELECT search_id, created_at, action, rank, item_id, item_label
         FROM click_logs
         WHERE created_at >= ?
         ORDER BY created_at ASC`
      ).bind(oldest).all();
      for (const c of (clicksRes.results || [])) {
        const arr = clicksBySearch.get(c.search_id) || [];
        arr.push(c);
        clicksBySearch.set(c.search_id, arr);
      }
    }

    // 3) 集計サマリー
    const summaryRes = await env.DB.prepare(
      `SELECT
         COUNT(*) AS total_searches,
         SUM(CASE WHEN s.result_count = 0 THEN 1 ELSE 0 END) AS zero_result_searches,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM click_logs c WHERE c.search_id = s.id) THEN 1 ELSE 0 END) AS searches_with_clicks,
         SUM(CASE WHEN s.tab = 'manual' THEN 1 ELSE 0 END) AS manual_searches,
         SUM(CASE WHEN s.tab = 'compat' THEN 1 ELSE 0 END) AS compat_searches
       FROM search_logs s
       ${where}`
    ).bind(...params).first();

    const clickCountRes = await env.DB.prepare(
      `SELECT COUNT(*) AS total_clicks,
              SUM(CASE WHEN c.action IN ('open_pdf', 'open_compat_pdf') THEN 1 ELSE 0 END) AS pdf_clicks
       FROM click_logs c
       JOIN search_logs s ON s.id = c.search_id
       ${where}`
    ).bind(...params).first();

    // 4) よく検索されるキーワード TOP25
    const topQueriesRes = await env.DB.prepare(
      `SELECT s.query, s.tab,
              COUNT(*) AS count,
              ROUND(AVG(s.result_count), 1) AS avg_results,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM click_logs c WHERE c.search_id = s.id) THEN 1 ELSE 0 END) AS clicked_searches
       FROM search_logs s
       ${where}
       GROUP BY s.query, s.tab
       ORDER BY count DESC
       LIMIT 25`
    ).bind(...params).all();

    // 5) 0件または未クリックの検索語 TOP25（改善ヒント）
    const unansweredWhere = where
      ? `${where} AND (s.result_count = 0 OR NOT EXISTS (SELECT 1 FROM click_logs c WHERE c.search_id = s.id))`
      : `WHERE (s.result_count = 0 OR NOT EXISTS (SELECT 1 FROM click_logs c WHERE c.search_id = s.id))`;
    const unansweredRes = await env.DB.prepare(
      `SELECT s.query, s.tab,
              COUNT(*) AS count,
              SUM(CASE WHEN s.result_count = 0 THEN 1 ELSE 0 END) AS zero_count
       FROM search_logs s
       ${unansweredWhere}
       GROUP BY s.query, s.tab
       ORDER BY zero_count DESC, count DESC
       LIMIT 25`
    ).bind(...params).all();

    // 6) よく確認された節・原本ページ TOP25
    const topClickedRes = await env.DB.prepare(
      `SELECT c.item_id, c.item_label, c.tab,
              COUNT(*) AS clicks,
              SUM(CASE WHEN c.action IN ('open_pdf', 'open_compat_pdf') THEN 1 ELSE 0 END) AS pdf_clicks,
              ROUND(AVG(c.rank), 1) AS avg_rank
       FROM click_logs c
       JOIN search_logs s ON s.id = c.search_id
       ${where}
       GROUP BY c.item_id, c.item_label, c.tab
       ORDER BY clicks DESC
       LIMIT 25`
    ).bind(...params).all();

    // 7) 日別推移（JST）
    const dailyRes = await env.DB.prepare(
      `SELECT date(datetime(s.created_at, '+9 hours')) AS day,
              COUNT(*) AS searches,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM click_logs c WHERE c.search_id = s.id) THEN 1 ELSE 0 END) AS clicked_searches
       FROM search_logs s
       ${where}
       GROUP BY day
       ORDER BY day DESC
       LIMIT 31`
    ).bind(...params).all();

    const totalSearches = Number(summaryRes?.total_searches || 0);
    const searchesWithClicks = Number(summaryRes?.searches_with_clicks || 0);

    const recent = recentRows.map(r => {
      let top = [];
      try { top = JSON.parse(r.top_results || "[]"); } catch {}
      return {
        ...r,
        top_results: top,
        clicks: clicksBySearch.get(r.id) || [],
      };
    });

    return jsonResp({
      filter: { days, tab, q, limit },
      summary: {
        total_searches: totalSearches,
        searches_with_clicks: searchesWithClicks,
        total_clicks: Number(clickCountRes?.total_clicks || 0),
        pdf_clicks: Number(clickCountRes?.pdf_clicks || 0),
        zero_result_searches: Number(summaryRes?.zero_result_searches || 0),
        manual_searches: Number(summaryRes?.manual_searches || 0),
        compat_searches: Number(summaryRes?.compat_searches || 0),
        ctr_pct: totalSearches ? Math.round((searchesWithClicks / totalSearches) * 1000) / 10 : 0,
      },
      top_queries: topQueriesRes.results || [],
      unanswered_queries: unansweredRes.results || [],
      top_clicked: topClickedRes.results || [],
      daily: (dailyRes.results || []).reverse(),
      recent,
    }, 200, cors);
  } catch (e) {
    return jsonResp({ error: `Query failed: ${e.message || e}` }, 500, cors);
  }
}

async function handleAdminExportCsv(request, env, url, cors) {
  const authErr = checkAdminAuth(request, env, cors);
  if (authErr) return authErr;

  const { where, params } = buildFilterWhere(url);
  try {
    const res = await env.DB.prepare(
      `SELECT s.id, s.created_at, s.session_id, s.tab, s.mode, s.line, s.query,
              s.result_count, s.top_results, s.elapsed_ms, s.cache_hit
       FROM search_logs s
       ${where}
       ORDER BY s.created_at DESC
       LIMIT 5000`
    ).bind(...params).all();
    const rows = res.results || [];

    const clicksBySearch = new Map();
    if (rows.length) {
      const oldest = rows[rows.length - 1].created_at;
      const cRes = await env.DB.prepare(
        `SELECT search_id, action, rank, item_label FROM click_logs WHERE created_at >= ? ORDER BY created_at ASC`
      ).bind(oldest).all();
      for (const c of (cRes.results || [])) {
        const arr = clicksBySearch.get(c.search_id) || [];
        arr.push(c);
        clicksBySearch.set(c.search_id, arr);
      }
    }

    const header = [
      "日時(JST)", "タブ", "検索方式", "系統", "検索語", "ヒット件数",
      "上位表示候補", "確認クリック数", "確認した項目（順位・操作・項目）", "PDF閲覧", "応答(ms)", "キャッシュ", "セッションID", "検索ID"
    ];
    const lines = [header.map(csvCell).join(",")];
    for (const r of rows) {
      let top = [];
      try { top = JSON.parse(r.top_results || "[]"); } catch {}
      const topStr = top.map((x, i) => `${i + 1}.${x.label || x.id}${x.page ? `(p.${x.page})` : ""}`).join(" / ");
      const clicks = clicksBySearch.get(r.id) || [];
      const clickStr = clicks.map(c => {
        const act = c.action === "open_pdf" || c.action === "open_compat_pdf" ? "PDF" : "詳細";
        return `${c.rank ? c.rank + "位:" : ""}[${act}]${c.item_label || ""}`;
      }).join(" / ");
      const hasPdf = clicks.some(c => c.action === "open_pdf" || c.action === "open_compat_pdf") ? "あり" : "";
      lines.push([
        toJstString(r.created_at),
        r.tab === "compat" ? "対応表" : "取説",
        r.mode,
        r.line,
        r.query,
        r.result_count,
        topStr,
        clicks.length,
        clickStr,
        hasPdf,
        r.elapsed_ms,
        r.cache_hit,
        r.session_id,
        r.id,
      ].map(csvCell).join(","));
    }

    const bom = "\uFEFF";
    const filename = `nanowin_search_logs_${toJstString(new Date().toISOString()).slice(0, 10)}.csv`;
    return new Response(bom + lines.join("\r\n"), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        ...cors,
      },
    });
  } catch (e) {
    return jsonResp({ error: `Export failed: ${e.message || e}` }, 500, cors);
  }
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
        db_configured: Boolean(env.DB),
        admin_configured: Boolean(env.ADMIN_TOKEN),
      }, 200, cors);
    }

    if (url.pathname === "/log" && request.method === "POST") {
      if (!origin || !allowed.includes(origin)) {
        return jsonResp({ error: "Forbidden origin" }, 403, cors);
      }
      return handleLog(request, env, cors);
    }

    if (url.pathname === "/admin/logs" && request.method === "GET") {
      if (origin && !allowed.includes(origin)) {
        return jsonResp({ error: "Forbidden origin" }, 403, cors);
      }
      return handleAdminLogs(request, env, url, cors);
    }

    if (url.pathname === "/admin/export.csv" && request.method === "GET") {
      if (origin && !allowed.includes(origin)) {
        return jsonResp({ error: "Forbidden origin" }, 403, cors);
      }
      return handleAdminExportCsv(request, env, url, cors);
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
      return jsonResp({ error: `Claude API error (${upstream.status}): ${errTxt.slice(0, 160)}` }, upstream.status === 429 ? 429 : 502, cors);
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
