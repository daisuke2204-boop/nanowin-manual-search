// v1: 取説検索エンジン (app/search_engine.py のブラウザ移植版)
// BM25(事前計算済み転置索引) / ベクトル(Gemini REST API直叩き) / ハイブリッド(RRF)

const RRF_K = 60;
const HYBRID_BM25_WEIGHT = 0.25;
const EXPANSION_WEIGHT = 0.4;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9.\-/]*/g;

// 助詞・助動詞など単独1文字で誤爆しやすいひらがな
const STOP_SINGLE_HIRA = new Set([
  "あ", "い", "う", "え", "お", "か", "が", "き", "く", "け", "こ",
  "さ", "し", "す", "せ", "そ", "た", "だ", "ち", "つ", "っ", "て", "で", "と", "ど",
  "な", "に", "ぬ", "ね", "の", "は", "ば", "ひ", "ふ", "へ", "ほ",
  "ま", "み", "む", "め", "も", "や", "ゆ", "よ", "ら", "り", "る", "れ", "ろ", "わ", "を", "ん",
]);

// 助動詞・補助動詞などクエリ内でノイズになりやすいひらがな機能語
const STOP_HIRA_WORDS = new Set([
  "ない", "いる", "ある", "なる", "せる", "れる", "られる", "させる",
  "たい", "ない", "ます", "です", "まし", "でし", "くだ", "さい", "くださる",
  "よう", "いい", "よい", "しまう", "しまっ", "おく", "おい",
]);

export class MissingKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MissingKeyError";
    this.keyError = true;
  }
}

export function norm(text) {
  return String(text || "").normalize("NFKC").toLowerCase();
}

export class StaticSearchEngine {
  /**
   * @param {object} opts
   * @param {Array} opts.sections     data/sections.json
   * @param {object} opts.enrich      data/enrich.json
   * @param {Array} opts.thesaurus    data/thesaurus.json
   * @param {object} opts.bm25Index   data/bm25_index.json
   * @param {string} [opts.embedProxyUrl] Cloudflare Workers 等の中継プロキシURL (/embed)
   * @param {(which: "body"|"full") => Promise<Float32Array>} [opts.loadEmbedding]
   */
  constructor({ sections, enrich, thesaurus, bm25Index, embedProxyUrl = "", loadEmbedding }) {
    this.sections = sections;
    this.enrich = enrich || {};
    this.thesaurus = thesaurus || [];
    this.info = bm25Index.info;
    this.embMeta = bm25Index.emb_meta;
    this.bm25Body = bm25Index.bm25_body;
    this.bm25Full = bm25Index.bm25_full;
    this.embedProxyUrl = (embedProxyUrl || "").trim();
    this._qTokens = new Map(
      Object.entries(bm25Index.q_tokens || {}).map(([sid, qlist]) => [sid, qlist.map(arr => new Set(arr))])
    );
    this._thesaurusNorm = this.thesaurus.map(g => [g.canonical, ...(g.variants || [])].map(norm));
    this._loadEmbedding = loadEmbedding || null;
    this._embCache = new Map();       // query embedding cache
    this._embMat = { body: null, full: null };

    // 語彙＋表層形マップから最長一致スキャン用の辞書を構築
    this._surfaceMap = bm25Index.surface_map || {};
    this._vocab = new Set([
      ...Object.keys(this.bm25Body.idf),
      ...Object.keys(this.bm25Full.idf),
    ]);
    // マッチ候補: 2文字以上の全語彙 + 全surface_map + 1文字漢字/英数語彙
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

  /**
   * ブラウザ上で janome なしに コーパス語彙・活用形マップ + Intl.Segmenter境界でトークン化する。
   */
  tokenize(text) {
    const s = norm(text);
    const n = s.length;
    const tokens = [];

    // Intl.Segmenter で「単語の開始/終了位置」の集合を作る（1文字漢字の途中誤爆を防ぐ）
    const boundaries = new Set([0, n]);
    const segWords = [];
    if (this._segmenter) {
      for (const seg of this._segmenter.segment(s)) {
        boundaries.add(seg.index);
        boundaries.add(seg.index + seg.segment.length);
        if (seg.isWordLike) segWords.push(seg.segment.trim());
      }
    }

    // 1) 全文に対して左から最長一致スキャン（2文字以上は複合語・活用形をそのまま拾い、1文字語は単語境界一致のみ許可）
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

    // 2) ハイライト用に未知の2文字以上の非ひらがな単語も保持
    const existing = new Set(tokens);
    for (const w of segWords) {
      if (w.length >= 2 && !existing.has(w) && !STOP_HIRA_WORDS.has(w) && !/^[ぁ-ん]+$/.test(w)) {
        tokens.push(w);
        existing.add(w);
      }
    }

    // 3) ASCII英数・型番・節番号トークン（Python版と同一）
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

  async embedQuery(query, apiKey) {
    const key = (apiKey || "").trim();
    const useProxy = !key && Boolean(this.embedProxyUrl);
    if (!key && !useProxy) {
      throw new MissingKeyError("Gemini APIキーが未設定のため、ベクトル検索は使えません");
    }
    const cacheKey = `${useProxy ? "proxy" : key.slice(-8)}:${query}`;
    if (this._embCache.has(cacheKey)) return this._embCache.get(cacheKey);

    let vals;
    if (useProxy) {
      let resp;
      try {
        resp = await fetch(this.embedProxyUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: query }),
        });
      } catch (e) {
        throw new Error(`埋め込み中継サーバに接続できません: ${e.message || e}`);
      }
      if (!resp.ok) {
        const msg = await resp.text().catch(() => "");
        throw new Error(`埋め込み中継サーバでエラーが発生しました(${resp.status}): ${msg.slice(0, 120)}`);
      }
      const data = await resp.json();
      vals = data.values || (data.embedding && data.embedding.values);
    } else {
      const model = this.embMeta.model || "gemini-embedding-001";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent`;
      let resp;
      try {
        resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            model: `models/${model}`,
            content: { parts: [{ text: query }] },
            taskType: "RETRIEVAL_QUERY",
          }),
        });
      } catch (e) {
        throw new Error(`Gemini APIに接続できません（インターネット接続を確認）: ${e.message || e}`);
      }
      if (!resp.ok) {
        const msg = await resp.text().catch(() => "");
        if (resp.status === 401 || resp.status === 403 || msg.includes("API_KEY_INVALID") || msg.includes("API key not valid")) {
          throw new MissingKeyError("Gemini APIキーが正しくありません");
        }
        throw new Error(`Gemini APIの呼び出しに失敗しました(${resp.status}): ${msg.slice(0, 120)}`);
      }
      const data = await resp.json();
      vals = data.embedding && data.embedding.values;
    }

    if (!vals || !vals.length) throw new Error("Gemini APIの応答形式が不正です");
    const v = Float32Array.from(vals);
    let normSq = 0;
    for (let i = 0; i < v.length; i++) normSq += v[i] * v[i];
    const inv = 1 / Math.sqrt(normSq || 1);
    for (let i = 0; i < v.length; i++) v[i] *= inv;
    if (this._embCache.size > 500) this._embCache.clear();
    this._embCache.set(cacheKey, v);
    return v;
  }

  async _getEmbMatrix(which) {
    if (this._embMat[which]) return this._embMat[which];
    if (!this._loadEmbedding) throw new Error("埋め込みデータのローダーが未設定です");
    this._embMat[which] = await this._loadEmbedding(which);
    return this._embMat[which];
  }

  async _vec(query, full, apiKey) {
    const which = full ? "full" : "body";
    const [mat, qv] = await Promise.all([
      this._getEmbMatrix(which),
      this.embedQuery(query, apiKey),
    ]);
    const rows = this.embMeta.rows;
    const dims = this.embMeta.dims;
    const sims = new Array(rows);
    for (let r = 0; r < rows; r++) {
      const off = r * dims;
      let dot = 0;
      for (let d = 0; d < dims; d++) dot += mat[off + d] * qv[d];
      sims[r] = [r, dot];
    }
    sims.sort((a, b) => b[1] - a[1]);
    return sims;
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

  async rank(query, mode, apiKey) {
    if (mode === "bm25_body") return this._bm25(query, false);
    if (mode === "bm25") return this._bm25(query, true);
    if (mode === "vec_body") return this._vec(query, false, apiKey);
    if (mode === "vec") return this._vec(query, true, apiKey);
    if (mode === "hybrid") {
      const vecRank = await this._vec(query, false, apiKey);
      const bmRank = this._bm25(query, true);
      return StaticSearchEngine._rrf([1.0, vecRank], [HYBRID_BM25_WEIGHT, bmRank]);
    }
    throw new Error(`不明なモード: ${mode}`);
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

  async search(query, { mode = "bm25", line = null, topK = 10, apiKey = null } = {}) {
    const q = String(query || "").trim();
    if (!q) return { query: q, mode, hits: [], expanded: [], terms: [] };
    const ranking = await this.rank(q, mode, apiKey);
    const expanded = mode === "bm25" || mode === "hybrid" ? this.expand(q) : [];
    const qTokens = new Set(this.tokenize(q));
    const terms = [...new Set([...qTokens, ...expanded])].sort((a, b) => b.length - a.length);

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
        matched_question: mode !== "bm25_body" && mode !== "vec_body" ? this._matchedQuestion(s.id, qTokens) : null,
      });
      if (hits.length >= topK) break;
    }
    return { query: q, mode, hits, expanded, terms };
  }

  getSection(sid) {
    const s = this.sections.find(x => x.id === sid);
    return s ? { ...s, questions: this.enrich[sid] || [] } : null;
  }
}
