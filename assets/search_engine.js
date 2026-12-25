// v1: 取説検索エンジン（Claude AI検索 / BM25 / ハイブリッド RRF）
// 生成AIの回答文は出さず、Claude API で該当する取扱説明書の節IDを選定し、原文とページ画像を表示する。

const RRF_K = 60;
const HYBRID_BM25_WEIGHT = 0.35;
const EXPANSION_WEIGHT = 0.4;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9.\-/]*/g;

export const SEARCH_MODES = {
  claude: "Claude AI検索",
  hybrid: "ハイブリッド（Claude＋BM25）",
  bm25: "BM25（想定質問＋言い換え辞書）",
  bm25_body: "BM25（本文のみ）",
};
export const COMPARE_MODES = ["bm25", "claude", "hybrid"];
export const DEFAULT_MODE = "claude";

const STOP_SINGLE_HIRA = new Set([
  "あ", "い", "う", "え", "お", "か", "が", "き", "く", "け", "こ",
  "さ", "し", "す", "せ", "そ", "た", "だ", "ち", "つ", "っ", "て", "で", "と", "ど",
  "な", "に", "ぬ", "ね", "の", "は", "ば", "ひ", "ふ", "へ", "ほ",
  "ま", "み", "む", "め", "も", "や", "ゆ", "よ", "ら", "り", "る", "れ", "ろ", "わ", "を", "ん",
]);

const STOP_HIRA_WORDS = new Set([
  "ない", "いる", "ある", "なる", "せる", "れる", "られる", "させる",
  "たい", "ます", "です", "まし", "でし", "くだ", "さい", "くださる",
  "よう", "いい", "よい", "しまう", "しまっ", "おく", "おい",
]);

export function norm(text) {
  return String(text || "").normalize("NFKC").toLowerCase();
}

export class StaticSearchEngine {
  /**
   * @param {object} opts
   * @param {Array} opts.sections         data/sections.json
   * @param {object} opts.enrich          data/enrich.json
   * @param {Array} opts.thesaurus        data/thesaurus.json
   * @param {object} opts.bm25Index       data/bm25_index.json
   * @param {string} [opts.claudeSearchUrl] Cloudflare Worker /search URL
   */
  constructor({ sections, enrich, thesaurus, bm25Index, claudeSearchUrl = "" }) {
    this.sections = sections;
    this.indexById = new Map(sections.map((s, idx) => [s.id, idx]));
    this.enrich = enrich || {};
    this.thesaurus = thesaurus || [];
    this.info = bm25Index.info;
    this.bm25Body = bm25Index.bm25_body;
    this.bm25Full = bm25Index.bm25_full;
    this.claudeSearchUrl = (claudeSearchUrl || "").trim();
    this._qTokens = new Map(
      Object.entries(bm25Index.q_tokens || {}).map(([sid, qlist]) => [sid, qlist.map(arr => new Set(arr))])
    );
    this._thesaurusNorm = this.thesaurus.map(g => [g.canonical, ...(g.variants || [])].map(norm));
    this._claudeCache = new Map();

    this._surfaceMap = bm25Index.surface_map || {};
    this._vocab = new Set([
      ...Object.keys(this.bm25Body.idf),
      ...Object.keys(this.bm25Full.idf),
    ]);
    this._dict = new Map();
    for (const term of this._vocab) {
      if (term.length === 1 && STOP_SINGLE_HIRA.has(term)) continue;
      this._dict.set(term, term);
    }
    for (const [surf, base] of Object.entries(this._surfaceMap)) {
      if (!this._dict.has(surf)) this._dict.set(surf, base);
    }
    this._maxDictLen = 0;
    for (const k of this._dict.keys()) {
      if (k.length > this._maxDictLen) this._maxDictLen = k.length;
    }
    this._segmenter = typeof Intl !== "undefined" && Intl.Segmenter
      ? new Intl.Segmenter("ja", { granularity: "word" })
      : null;
  }

  tokenize(text) {
    const s = norm(text);
    const n = s.length;
    const tokens = [];

    const boundaries = new Set([0, n]);
    const segWords = [];
    if (this._segmenter) {
      for (const seg of this._segmenter.segment(s)) {
        boundaries.add(seg.index);
        boundaries.add(seg.index + seg.segment.length);
        if (seg.isWordLike) segWords.push(seg.segment.trim());
      }
    }

    let i = 0;
    while (i < n) {
      let matchedLen = 0;
      let matchedBase = null;
      const maxL = Math.min(this._maxDictLen, n - i);
      for (let len = maxL; len >= 1; len--) {
        if (len === 1 && this._segmenter && !(boundaries.has(i) && boundaries.has(i + 1))) continue;
        const sub = s.slice(i, i + len);
        if (STOP_HIRA_WORDS.has(sub)) continue;
        const base = this._dict.get(sub);
        if (base !== undefined && !STOP_HIRA_WORDS.has(base)) {
          if (/^[a-z0-9]+$/.test(sub)) {
            const prevOk = i === 0 || !/[a-z0-9]/.test(s[i - 1]);
            const nextOk = i + len === n || !/[a-z0-9]/.test(s[i + len]);
            if (!prevOk || !nextOk) continue;
          }
          matchedLen = len;
          matchedBase = base;
          break;
        }
      }
      if (matchedBase !== null) {
        tokens.push(matchedBase);
        i += matchedLen;
      } else {
        i += 1;
      }
    }

    const existing = new Set(tokens);
    for (const w of segWords) {
      if (w.length >= 2 && !existing.has(w) && !STOP_HIRA_WORDS.has(w) && !/^[ぁ-ん]+$/.test(w)) {
        tokens.push(w);
        existing.add(w);
      }
    }

    const ascii = s.match(ASCII_TOKEN_RE);
    if (ascii) tokens.push(...ascii);

    return tokens;
  }

  expand(query) {
    const q = norm(query);
    const added = [];
    for (const terms of this._thesaurusNorm) {
      if (terms.some(t => t && q.includes(t))) {
        for (const t of terms) {
          if (t && !q.includes(t) && !added.includes(t)) added.push(t);
        }
      }
    }
    return added;
  }

  _bm25Scores(index, tokens) {
    const scores = new Float64Array(index.doc_len.length);
    const { k1, b, avgdl, doc_len, idf, postings } = index;
    for (const q of tokens) {
      const termIdf = idf[q];
      if (termIdf === undefined) continue;
      const plist = postings[q];
      if (!plist) continue;
      for (let j = 0; j < plist.length; j++) {
        const docIdx = plist[j][0];
        const tf = plist[j][1];
        scores[docIdx] += termIdf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc_len[docIdx] / avgdl))));
      }
    }
    return scores;
  }

  _bm25(query, full) {
    const tokens = this.tokenize(query);
    if (!tokens.length) return [];
    const idx = full ? this.bm25Full : this.bm25Body;
    const scores = this._bm25Scores(idx, tokens);
    if (full) {
      const tokSet = new Set(tokens);
      const expTokens = [];
      for (const e of this.expand(query)) {
        for (const t of this.tokenize(e)) {
          if (!tokSet.has(t)) expTokens.push(t);
        }
      }
      if (expTokens.length) {
        const expScores = this._bm25Scores(idx, expTokens);
        for (let i = 0; i < scores.length; i++) {
          scores[i] += EXPANSION_WEIGHT * expScores[i];
        }
      }
    }
    const order = [];
    for (let i = 0; i < scores.length; i++) {
      if (scores[i] > 0) order.push([i, scores[i]]);
    }
    order.sort((a, b) => b[1] - a[1]);
    return order;
  }

  async _claudeSearch(query, { line = null, topK = 10 } = {}) {
    if (!this.claudeSearchUrl) {
      throw new Error("Claude検索プロキシのURLが設定されていません");
    }
    const reqK = Math.max(topK, 10);
    const cacheKey = `${line || ""}|${reqK}|${query}`;
    if (this._claudeCache.has(cacheKey)) {
      return this._claudeCache.get(cacheKey);
    }

    let resp;
    try {
      resp = await fetch(this.claudeSearchUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, line: line || "", top_k: reqK }),
      });
    } catch (e) {
      throw new Error(`Claude検索サーバに接続できません: ${e.message || e}`);
    }

    if (!resp.ok) {
      let detail = "";
      try {
        const j = await resp.json();
        detail = j.error || "";
      } catch {
        detail = await resp.text().catch(() => "");
      }
      throw new Error(`Claude検索エラー(${resp.status}): ${detail.slice(0, 140) || "応答に失敗しました"}`);
    }

    const data = await resp.json();
    const ranking = [];
    const ids = Array.isArray(data.ids) ? data.ids : [];
    for (let r = 0; r < ids.length; r++) {
      const idx = this.indexById.get(ids[r]);
      if (idx !== undefined) {
        ranking.push([idx, Math.max(0.01, 1 - r * 0.05)]);
      }
    }
    const result = {
      ranking,
      aiTerms: Array.isArray(data.terms) ? data.terms : [],
      model: data.model || "",
      cacheHit: resp.headers.get("X-Cache") || "",
    };
    if (this._claudeCache.size > 200) this._claudeCache.clear();
    this._claudeCache.set(cacheKey, result);
    return result;
  }

  static _rrf(...weighted) {
    const fused = new Map();
    for (const [weight, ranking] of weighted) {
      for (let r = 0; r < ranking.length; r++) {
        const idx = ranking[r][0];
        fused.set(idx, (fused.get(idx) || 0) + weight / (RRF_K + r + 1));
      }
    }
    return [...fused.entries()].sort((a, b) => b[1] - a[1]);
  }

  _snippet(text, terms, nLines = 3) {
    const lines = String(text || "").split(/\r?\n/).filter(l => l.trim());
    const scored = lines.map((l, i) => {
      const nl = norm(l);
      let sc = 0;
      for (const t of terms) if (t && nl.includes(t)) sc++;
      return [sc, i];
    });
    scored.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]));
    let best = scored.slice(0, nLines).filter(x => x[0] > 0).map(x => x[1]).sort((a, b) => a - b);
    if (!best.length) best = Array.from({ length: Math.min(nLines, lines.length) }, (_, i) => i);
    return best.map(i => lines[i]);
  }

  _matchedQuestion(sid, qTokens) {
    const qs = this.enrich[sid] || [];
    const qts = this._qTokens.get(sid) || [];
    let best = null;
    let bestN = 0;
    for (let i = 0; i < qs.length; i++) {
      let n = 0;
      const tset = qts[i];
      if (tset) {
        for (const t of qTokens) if (tset.has(t)) n++;
      }
      if (n > bestN) {
        bestN = n;
        best = qs[i];
      }
    }
    return best;
  }

  async search(query, { mode = DEFAULT_MODE, line = null, topK = 10 } = {}) {
    const q = String(query || "").trim();
    if (!q) return { query: q, mode, hits: [], expanded: [], terms: [] };

    let ranking = [];
    let aiTerms = [];
    let model = "";
    let cacheHit = "LOCAL";

    if (mode === "bm25_body") {
      ranking = this._bm25(q, false);
    } else if (mode === "bm25") {
      ranking = this._bm25(q, true);
    } else if (mode === "claude") {
      const cr = await this._claudeSearch(q, { line, topK });
      ranking = cr.ranking;
      aiTerms = cr.aiTerms;
      model = cr.model;
      cacheHit = cr.cacheHit || "MISS";
    } else if (mode === "hybrid") {
      const cr = await this._claudeSearch(q, { line, topK });
      const bm = this._bm25(q, true);
      ranking = StaticSearchEngine._rrf([1.0, cr.ranking], [HYBRID_BM25_WEIGHT, bm]);
      aiTerms = cr.aiTerms;
      model = cr.model;
      cacheHit = cr.cacheHit || "MISS";
    } else {
      throw new Error(`不明なモード: ${mode}`);
    }

    const expanded = mode === "bm25" || mode === "hybrid" ? this.expand(q) : [];
    const qTokens = new Set(this.tokenize(q));
    const terms = [...new Set([...qTokens, ...expanded, ...aiTerms.map(norm)])]
      .filter(t => t && t.length >= 2)
      .sort((a, b) => b.length - a.length);

    const hits = [];
    for (const [idx, score] of ranking) {
      const s = this.sections[idx];
      if (line && s.line !== line) continue;
      hits.push({
        id: s.id,
        score: Math.round(score * 10000) / 10000,
        doc: s.doc,
        line: s.line,
        section_no: s.section_no,
        title: s.title,
        path: s.path,
        printed_page: s.printed_page,
        pdf_file: s.pdf_file,
        pdf_pages: s.pdf_pages,
        doc_key: s.doc_key,
        snippet: this._snippet(s.text, terms),
        matched_question: mode === "bm25" || mode === "hybrid" ? this._matchedQuestion(s.id, qTokens) : null,
      });
      if (hits.length >= topK) break;
    }
    return { query: q, mode, hits, expanded, terms, model, cacheHit };
  }

  getSection(sid) {
    const s = this.sections.find(x => x.id === sid);
    return s ? { ...s, questions: this.enrich[sid] || [] } : null;
  }
}
