// v2: 対応確認エンジン (app/compat_engine.py + app/compat_common.py のブラウザ移植版)
// 生成AIは使わず、規則ベースで質問を解釈して data/compat.json から該当行を返す。

export const MAKER_ALIASES = {
  "トヨタ": ["トヨタ", "TOYOTA"],
  "レクサス": ["レクサス", "LEXUS"],
  "日産": ["日産", "ニッサン", "NISSAN"],
  "ホンダ": ["ホンダ", "HONDA"],
  "三菱": ["三菱", "ミツビシ", "MITSUBISHI"],
  "スズキ": ["スズキ", "SUZUKI"],
  "ダイハツ": ["ダイハツ", "DAIHATSU"],
  "マツダ": ["マツダ", "MAZDA"],
  "スバル": ["スバル", "SUBARU"],
  "いすゞ": ["いすゞ", "いすず", "ISUZU"],
  "日野": ["日野", "HINO"],
  "三菱ふそう": ["三菱ふそう", "ふそう", "FUSO"],
  "UDトラックス": ["UDトラックス"],
  "VW": ["VW", "フォルクスワーゲン", "VOLKSWAGEN"],
  "アウディ": ["AUDI", "アウディ"],
  "BMW": ["BMW"],
  "MINI": ["MINI", "ミニ"],
  "メルセデス・ベンツ": ["MERCEDES", "メルセデス", "ベンツ"],
  "ポルシェ": ["PORSCHE", "ポルシェ"],
  "ベントレー": ["ベントレー", "BENTLEY"],
  "マセラティ": ["マセラティ", "MASERATI"],
  "フェラーリ": ["フェラーリ", "FERRARI"],
  "アルファロメオ": ["ALFAROMEO", "アルファロメオ", "アルファ"],
  "フィアット": ["FIAT", "フィアット"],
};

export const FUNC_WORDS = [
  ["エーミング", ["エーミング", "エイミング", "キャリブレーション", "光軸", "軸調整", "校正", "較正", "AIMING"]],
  ["自己診断", ["自己診断", "故障コード", "DTC", "ダイアグ", "診断"]],
  ["データモニタ", ["データモニタ", "データーモニタ", "ライブデータ", "モニタ"]],
  ["フリーズフレームデータ", ["フリーズフレーム", "FFD"]],
  ["アクティブテスト", ["アクティブテスト", "強制駆動"]],
  ["カスタマイズ", ["カスタマイズ"]],
  ["作業サポート", ["作業サポート", "作業サポ"]],
];

export const SYSTEM_ALIASES = [
  ["BSM", "ブラインドスポット", "後側方", "BSW", "BSI", "RCTA", "SRVD", "RVM"],
  ["ACC", "クルコン", "レーダークルーズ", "車間クルーズ", "クルーズ", "MRCC", "DTR", "ディストロニック", "車間自動制御"],
  ["自動ブレーキ", "AEB", "衝突被害軽減", "プリクラッシュ", "PCS", "エマージェンシーブレーキ", "ブレーキサポート",
    "スマートブレーキ", "シティブレーキ", "FCM", "PCB", "AEBS", "AMB", "トラフィックアイ"],
  ["車線", "レーン", "LDA", "LKA", "LDW", "LDWS", "車線逸脱", "LKAS"],
  ["カメラ", "MFK", "KAFAS", "前方認識", "フロントカメラ", "ステレオカメラ", "単眼カメラ", "IMG", "FSC"],
  ["アイサイト", "EYESIGHT"],
  ["レーダー", "レーダ", "ミリ波", "SRR", "レーザー"],
  ["アラウンドビュー", "AVM", "マルチビュー", "パノラミックビュー", "全方位", "周辺監視", "マルチアラウンド", "360"],
  ["ソナー", "クリアランスソナー", "パーキングセンサ", "超音波", "パークトロニック"],
  ["タイヤ空気圧", "TPMS", "空気圧"],
  ["エアバッグ", "SRS", "エアバック"],
  ["ABS", "VSC", "VSA", "ESC", "ESP", "TRC"],
  ["ヘッドライト", "ヘッドランプ", "前照灯", "AFS", "オートレベリング", "レベライザ"],
  ["電動パーキング", "電動PKB", "EPB", "パーキングブレーキ", "PKB"],
  ["ハイブリッド", "HV", "EV", "駆動用バッテリ", "HVバッテリ"],
  ["DPF", "PM強制再生", "DPF再生", "PM堆積"],
  ["イモビライザ", "イモビ"],
  ["パワステ", "EPS", "パワーステアリング"],
];

const SQUASH_RE = /[\s/／・･,、\-－()（）\[\]［］「」:：.。]/g;
const ERA = { R: 2018, "令和": 2018, H: 1988, "平成": 1988 };

function isAsciiAlnum(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAlnum(ch) {
  return /[\p{L}\p{N}]/u.test(ch);
}

export function squash(s) {
  const norm = String(s || "").replaceAll("－", "ー").normalize("NFKC").toUpperCase();
  return norm.replace(SQUASH_RE, "");
}

export function codeMatches(token, pattern) {
  const p = squash(pattern);
  if (!p || !token) return false;
  if (token.length > p.length) return false;
  let literal = 0;
  for (let i = 0; i < token.length; i++) {
    const a = token[i];
    const b = p[i];
    if (b === "#" || b === "*") {
      if (!isAlnum(a)) return false;
    } else if (a !== b) {
      return false;
    } else {
      literal += 1;
    }
  }
  let pLiterals = 0;
  for (const c of p) {
    if (c !== "#" && c !== "*") pLiterals++;
  }
  if (literal < Math.min(2, pLiterals)) return false;
  return token.length === p.length || token.length >= 3;
}

export function parseQueryYear(q) {
  const s = String(q || "").normalize("NFKC");
  let m = s.match(/(令和|平成|(?<![A-Za-z0-9])[RH])\s*(\d{1,2})(?![0-9A-Za-z])\s*年?(?:\s*(\d{1,2})\s*月)?/i);
  if (m) {
    const eraKey = "RrHh".includes(m[1]) ? m[1].toUpperCase() : m[1];
    const year = ERA[eraKey] + parseInt(m[2], 10);
    const mon = m[3] ? parseInt(m[3], 10) : null;
    return [year, mon, m[0]];
  }
  m = s.match(/((?:19|20)\d{2})\s*(?:年|\/|\.)?\s*(?:(\d{1,2})\s*月?)?(?:年式|モデル|式)?/);
  if (m) {
    const monRaw = m[2] ? parseInt(m[2], 10) : null;
    const mon = monRaw && monRaw >= 1 && monRaw <= 12 ? monRaw : null;
    return [parseInt(m[1], 10), mon, m[0]];
  }
  return null;
}

export function parseRange(text) {
  const s = String(text || "").normalize("NFKC");
  const ys = [];
  const re = /((?:19|20)\d{2})(?:\s*[/.年]\s*(\d{1,2})(?!\d))?/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const y = parseInt(m[1], 10);
    const moRaw = m[2] ? parseInt(m[2], 10) : null;
    const mo = moRaw && moRaw >= 1 && moRaw <= 12 ? moRaw : null;
    ys.push([y, mo]);
  }
  if (!ys.length) return null;
  const openEnd = /(~|〜|～|以降)\s*$/.test(s.split("(")[0].trim()) || s.includes("以降");
  if (ys.length === 1) {
    return [ys[0], openEnd || /[~〜～]/.test(s) ? null : ys[0]];
  }
  return [ys[0], ys[ys.length - 1]];
}

export function yearInRange(y, mon, rng) {
  if (rng === null) return null;
  const [[sy, sm], end] = rng;
  const q = y * 12 + (mon || 6);
  const lo = sy * 12 + (sm || 1);
  if (end === null) {
    return q >= lo || (mon === null && y === sy);
  }
  const [ey, em] = end;
  const hi = ey * 12 + (em || 12);
  if (mon === null) return sy <= y && y <= ey;
  return lo <= q && q <= hi;
}

function uniqueOrdered(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

function intersects(arrA, setB) {
  for (const x of arrA) {
    if (setB.has(x)) return true;
  }
  return false;
}

export class CompatEngine {
  constructor(recs) {
    this.recs = recs;
    this.byId = new Map(recs.map(r => [r.id, r]));
    this.names = new Map(); // string -> Set<number>
    this.codes = []; // Array<[string, number]>
    this._buildVehicleIndex();
    this._aliasFlat = SYSTEM_ALIASES
      .flatMap((g, gi) => g.map(a => [squash(a), gi]))
      .sort((a, b) => b[0].length - a[0].length);
    this._makerFlat = Object.entries(MAKER_ALIASES)
      .flatMap(([k, al]) => al.map(a => [squash(a), k]))
      .sort((a, b) => b[0].length - a[0].length);
    this._funcFlat = FUNC_WORDS
      .flatMap(([k, ws]) => ws.map(w => [squash(w), k]))
      .sort((a, b) => b[0].length - a[0].length);
    this._sortedNames = [...this.names.keys()].sort((a, b) => b.length - a.length);
  }

  _buildVehicleIndex() {
    for (const r of this.recs) {
      if (r.kind !== "aiming" && r.kind !== "vehicle" && r.kind !== "aiming_sys") continue;
      let texts = r.kind !== "aiming_sys" ? [r.vehicle || ""] : [];
      if (r.kind === "aiming_sys") {
        texts = String(r.vehicles_example || "").split(/[,、]/);
      }
      for (let t of texts) {
        t = String(t).replaceAll("－", "ー").normalize("NFKC");
        const inside = [];
        const reIn = /[(（]([^)）]*)[)）]/g;
        let m;
        while ((m = reIn.exec(t)) !== null) inside.push(m[1]);
        const outside = t.replace(/[(（][^)）]*[)）]/g, " ");
        for (const part of outside.split(/\s*\/\s*|\s{2,}|など|※/)) {
          this._addName(part, r.id);
        }
        for (const inn of inside) {
          for (let piece of inn.split(/[,、/]|\s*~\s*/)) {
            piece = piece.trim();
            const compact = piece.replaceAll(" ", "");
            if (/^[0-9A-Za-z#*]{2,8}$/.test(compact)) {
              this.codes.push([compact, r.id]);
            } else {
              this._addName(piece.replace(/^(トヨタ|スバル|ダイハツ|スズキ|マツダ|日産|三菱|ホンダ)\s*/, ""), r.id);
            }
          }
        }
      }
      if (r.kind === "aiming") {
        const mc = String(r.model_code || "").normalize("NFKC");
        for (const piece of mc.split(/[/、,()（）\s]+/)) {
          if (/^[0-9A-Za-z#*]{2,10}$/.test(piece) && !/^\d{4}$/.test(piece)) {
            this.codes.push([piece, r.id]);
          }
        }
      }
    }
  }

  _addName(name, rid) {
    const k = squash(String(name).trim().replace(/(ハイブリッド|HYBRID)$/i, ""));
    if (k.length >= 2 && !/^[0-9#*]+$/.test(k)) {
      let set = this.names.get(k);
      if (!set) {
        set = new Set();
        this.names.set(k, set);
      }
      set.add(rid);
    }
  }

  static _findSpans(text, word, taken, gap) {
    const g = gap || new Array(text.length + 1).fill(false);
    const out = [];
    if (!word) return out;
    let start = text.indexOf(word);
    while (start >= 0) {
      const end = start + word.length;
      let ok = true;
      for (let i = start; i < end; i++) {
        if (taken[i]) { ok = false; break; }
      }
      if (ok && isAsciiAlnum(word[0]) && start > 0 && !g[start] && isAsciiAlnum(text[start - 1])) {
        ok = false;
      }
      if (ok && isAsciiAlnum(word[word.length - 1]) && end < text.length && !g[end] && isAsciiAlnum(text[end])) {
        ok = false;
      }
      if (ok) out.push([start, end]);
      start = text.indexOf(word, start + 1);
    }
    return out;
  }

  static _squashWithGaps(q) {
    const chars = [];
    const gap = [];
    let pending = false;
    const norm = String(q || "").replaceAll("－", "ー").normalize("NFKC").toUpperCase();
    for (const ch of norm) {
      if (/\s/.test(ch)) {
        pending = true;
        continue;
      }
      const s = squash(ch);
      if (!s) {
        pending = pending || "/／・･,、()（）[]［］「」".includes(ch);
        continue;
      }
      chars.push(s);
      gap.push(pending);
      pending = false;
    }
    gap.push(true);
    return [chars.join(""), gap];
  }

  interpret(q) {
    const [Q, gap] = CompatEngine._squashWithGaps(q);
    const taken = new Array(Q.length).fill(false);

    const take = (word) => {
      const spans = CompatEngine._findSpans(Q, word, taken, gap);
      for (const [s, e] of spans) {
        for (let i = s; i < e; i++) taken[i] = true;
      }
      return spans.length > 0;
    };

    const year = parseQueryYear(q);
    if (year) take(squash(year[2]));

    const makers = [];
    for (const [a, key] of this._makerFlat) {
      if (take(a) && !makers.includes(key)) makers.push(key);
    }
    if (makers.includes("MINI") && makers.includes("BMW")) {
      makers.splice(makers.indexOf("BMW"), 1);
    }

    let func = null;
    for (const [w, key] of this._funcFlat) {
      if (take(w)) func = func || key;
    }

    const vnames = [];
    for (const name of this._sortedNames) {
      if (Q.includes(name) && take(name)) vnames.push(name);
    }

    const rawTokens = String(q || "").normalize("NFKC").toUpperCase().match(/[0-9A-Z]{2,10}/g) || [];
    const tokens = rawTokens.filter(t => !/^(?:(?:19|20)\d{2}|\d{1,2})$/.test(t) && /\d/.test(t));
    const codes = tokens.filter(t => this.codes.some(([p]) => codeMatches(t, p)));

    if (vnames.length) {
      const vids = new Set();
      for (const n of vnames) {
        for (const id of this.names.get(n)) vids.add(id);
      }
      const vcodes = new Set();
      for (const [p, rid] of this.codes) {
        if (vids.has(rid)) vcodes.add(squash(p));
      }
      for (const t of rawTokens) {
        if (/^[A-Z]{2,4}$/.test(t) && vcodes.has(t) && !codes.includes(t)) {
          codes.push(t);
        }
      }
    }
    for (const c of codes) take(c);

    const groups = [];
    const literal = [];
    for (const [a, gi] of this._aliasFlat) {
      if (take(a) && !groups.includes(gi)) groups.push(gi);
    }

    let rest = "";
    for (let i = 0; i < Q.length; i++) {
      rest += (gap[i] ? " " : "") + (taken[i] ? " " : Q[i]);
    }
    for (let w of rest.split(/\s+/)) {
      w = w.replace(/(の|は|が|を|に|で|って|とか|も|対応|してる|している|できる|でき|ますか|ある|ない|車種|車|システム|この|という|か|？|\?)+$/, "");
      w = w.replace(/^(の|は|が|を|に|で)+/, "");
      if (w.length >= 2 && !/^(対応|してる|できる|できますか|ありますか|教えて|知りたい|について)$/.test(w)) {
        literal.push(w);
      }
    }

    return {
      query: q,
      makers,
      year,
      func,
      vehicle_names: vnames,
      codes,
      system_groups: groups,
      system_literals: literal,
    };
  }

  _systemScore(r, it) {
    const parts = [r.system, r.method, r.item, r.group, r.name].map(v => v ?? "").join(" ");
    const text = squash(parts + (r.kind === "aiming" ? " " + (r.doc || "") : ""));
    let score = 0;
    for (const gi of it.system_groups) {
      if (SYSTEM_ALIASES[gi].some(a => text.includes(squash(a)))) score += 2;
    }
    for (const w of it.system_literals) {
      if (text.includes(w)) {
        score += 2;
      } else if (w.length >= 3) {
        let hitBi = 0;
        for (let i = 0; i < w.length - 1; i++) {
          if (text.includes(w.slice(i, i + 2))) hitBi++;
        }
        if (hitBi >= (w.length - 1) * 0.6) score += 1;
      }
    }
    return score;
  }

  _rankBySystem(rs, it) {
    if (!it.system_groups.length && !it.system_literals.length) return [rs, null];
    const scored = rs.map((r, idx) => ({ s: this._systemScore(r, it), r, idx }));
    scored.sort((a, b) => (b.s - a.s) || (a.idx - b.idx));
    const hit = scored.filter(x => x.s > 0).map(x => x.r);
    return hit.length ? [hit, true] : [rs, false];
  }

  search(q) {
    const it = this.interpret(q);

    const vids = new Set();
    for (const n of it.vehicle_names) {
      const s = this.names.get(n);
      if (s) for (const id of s) vids.add(id);
    }
    const cids = new Set();
    for (const [p, rid] of this.codes) {
      if (it.codes.some(c => codeMatches(c, p))) cids.add(rid);
    }
    const ids = new Set([...vids, ...cids]);
    const isVehicleKind = (i) => {
      const k = this.byId.get(i).kind;
      return k === "aiming" || k === "vehicle";
    };

    let codeUnmatched = false;
    let vrowIds;
    if (it.vehicle_names.length && it.codes.length) {
      const both = new Set([...vids].filter(i => cids.has(i) && isVehicleKind(i)));
      const onlyV = new Set([...vids].filter(i => isVehicleKind(i)));
      vrowIds = both.size ? both : onlyV;
      codeUnmatched = !both.size && onlyV.size > 0;
    } else {
      vrowIds = new Set([...ids].filter(i => isVehicleKind(i)));
    }

    let vehicleRows = [...vrowIds].sort((a, b) => a - b).map(i => this.byId.get(i));
    if (it.makers.length) {
      const mSet = new Set(it.makers);
      const filtered = vehicleRows.filter(r => intersects(r.makers, mSet));
      if (filtered.length) vehicleRows = filtered;
    }
    if (it.func) {
      vehicleRows = vehicleRows.filter(r => r.func === it.func);
    }
    let outOfRange = 0;
    if (it.year) {
      const [y, mon] = it.year;
      const inr = vehicleRows.filter(r => yearInRange(y, mon, parseRange(r.years || r.model_code || "")) !== false);
      outOfRange = vehicleRows.length - inr.length;
      vehicleRows = inr;
    }
    let vSys;
    [vehicleRows, vSys] = this._rankBySystem(vehicleRows, it);

    // 対象メーカー: 指定 > 車種から推定
    const makers = [...it.makers];
    if (!makers.length) {
      for (const i of ids) {
        const r = this.byId.get(i);
        for (const m of r.makers) {
          if (!makers.includes(m)) makers.push(m);
        }
      }
    }
    const makerSet = new Set(makers);

    // 2) メーカー×システムのエーミング表
    let aimSys = [];
    if (!it.func || it.func === "エーミング") {
      const makerRows = this.recs.filter(r => r.kind === "aiming_sys" && intersects(r.makers, makerSet));
      const byName = makerRows.filter(r => vids.has(r.id));
      const byCode = makerRows.filter(r => cids.has(r.id));
      const byBoth = byName.filter(r => cids.has(r.id));
      const byVehicle = byBoth.length ? byBoth : (byCode.length ? byCode : byName);
      const vehicleGiven = Boolean(it.vehicle_names.length || it.codes.length);
      if (vehicleGiven && !byVehicle.length) {
        aimSys = [];
      } else {
        const base = byVehicle.length ? byVehicle : makerRows;
        const [ranked, matched] = this._rankBySystem(base, it);
        if (matched) aimSys = ranked;
        else if (byVehicle.length) aimSys = byVehicle;
        else if (matched === null && it.func === "エーミング") aimSys = makerRows;
      }
    }

    // 3) メーカー単位の対応システム一覧
    let sysRows = this.recs.filter(r => r.kind === "system" && intersects(r.makers, makerSet));
    let sSys;
    if (it.func === "エーミング") {
      sysRows = sysRows.filter(r => r.func === "作業サポート");
      [sysRows, sSys] = this._rankBySystem(sysRows, it);
      if (!sSys) sysRows = [];
    } else {
      if (it.func) sysRows = sysRows.filter(r => r.func === it.func);
      [sysRows, sSys] = this._rankBySystem(sysRows, it);
      if (sSys === null && it.func) {
        // そのまま返す
      } else if (!sSys) {
        sysRows = [];
      }
    }

    const sysCount = {};
    for (const r of this.recs) {
      if (r.kind === "system" && intersects(r.makers, makerSet)) {
        sysCount[r.func] = (sysCount[r.func] || 0) + 1;
      }
    }

    // 4) 対応年式
    const years = this.recs.filter(r => r.kind === "years" && intersects(r.makers, makerSet));

    return {
      interpretation: {
        ...it,
        makers,
        makers_given: it.makers,
        system_groups: it.system_groups.map(g => SYSTEM_ALIASES[g][0]),
      },
      vehicle_rows: vehicleRows.slice(0, 60),
      vehicle_total: vehicleRows.length,
      vehicle_system_filtered: vSys,
      out_of_range: outOfRange,
      aiming_sys_rows: aimSys.slice(0, 40),
      aiming_sys_total: aimSys.length,
      system_rows: sysRows.slice(0, 300),
      system_total: sysRows.length,
      system_count_by_func: sysCount,
      system_is_full_list: sSys === null && Boolean(it.func) && it.func !== "エーミング",
      years_rows: years,
      summary: this._summary(it, makers, vehicleRows, aimSys, sysRows, years, outOfRange, ids, vSys, sSys, codeUnmatched),
    };
  }

  _summary(it, makers, vrows, arows, srows, years, oor, ids, vSys, sSys, codeUnmatched) {
    const out = [];
    const vehicleGiven = Boolean(it.vehicle_names.length || it.codes.length);
    const sysGiven = Boolean(it.system_groups.length || it.system_literals.length);
    const sysWords = [...it.system_groups.map(g => SYSTEM_ALIASES[g][0]), ...it.system_literals].join("・");
    const diagFunc = Boolean(it.func) && it.func !== "エーミング";

    if (vehicleGiven && !ids.size) {
      out.push({ level: "none", text: "入力された車種・型式は、対応表の車種別の表に見つかりませんでした。" });
    }
    if (codeUnmatched) {
      out.push({ level: "warn", text: `型式「${it.codes.join("・")}」に合う行は車種別の表に無いため、車種名だけで探しています。` });
    }
    if (vrows.length && sysGiven && vSys === false) {
      const methods = uniqueOrdered(
        vrows.map(r => r.system || r.method || r.item || r.func).filter(Boolean)
      ).join("、");
      const docs = uniqueOrdered(vrows.map(r => r.doc)).join("・");
      out.push({
        level: "none",
        text: `${docs}にこの車種の記載はありますが、「${sysWords}」に当てはまる行はありません。この車種で記載されているのは: ${methods.slice(0, 120)}`,
      });
    } else if (vrows.length) {
      const r = vrows[0];
      const label = [r.vehicle || "", r.model_code || "", r.years || ""].filter(Boolean).join(" ");
      const what = [r.system || "", r.method || "", r.item || ""].filter(Boolean).join(" / ");
      out.push({ level: "ok", text: `車種別の対応表に記載があります（${vrows.length}件）。例: ${label} … ${what}` });
    } else if (vehicleGiven && ids.size && diagFunc) {
      out.push({
        level: "info",
        text: `「${it.func}」は車種別の表がありません（スーパーカー・マセラティを除く）。下のメーカー単位の対応システム一覧と、対応年式表で確認してください。`,
      });
    } else if (vehicleGiven && ids.size) {
      let msg = "この車種は対応表にありますが、";
      if (it.func) msg += `「${it.func}」`;
      if (it.year) msg += `・${it.year[2]}`;
      if (sysGiven) msg += `・「${sysWords}」`;
      out.push({ level: "none", text: msg + "に当てはまる行は記載が見つかりません。下の関連情報を確認してください。" });
    }

    const notes = uniqueOrdered(
      vrows.map(r => r.note || "").filter(n => n && !n.startsWith("画像PDF"))
    );
    for (const note of notes) {
      out.push({ level: "warn", text: `注記: ${note}` });
    }
    if (vrows.some(r => (r.note || "").startsWith("画像PDF"))) {
      out.push({ level: "info", text: "この行は画像だけのPDFからAIで読み取ったものです。原本のページ画像で確認してください。" });
    }
    if (oor) {
      out.push({ level: "info", text: `年式の範囲外の行が ${oor} 件あります（非表示）。年式を外して検索すると表示されます。` });
    }

    if (srows.length && sSys) {
      const r = srows[0];
      const where = r.group && r.group !== "システム一覧" && r.group !== "システム"
        ? `「${r.group}」の「${r.item}」`
        : `「${r.item}」`;
      out.push({
        level: "ok",
        text: `${makers.join("・")}の対応システム一覧（${r.func}）に${where}などがあります（メーカー単位の一覧のため、車種によっては未対応の場合があります）。`,
      });
    } else if (srows.length && sSys === null) {
      out.push({
        level: "info",
        text: `${makers.join("・")}の「${it.func}」対応システム一覧（${srows.length}項目）を下に表示しています（メーカー単位の一覧）。`,
      });
    } else if (sysGiven && diagFunc && makers.length) {
      out.push({
        level: "none",
        text: `${makers.join("・")}の「${it.func}」対応システム一覧に「${sysWords}」は見つかりません。`,
      });
    }

    const vehicleAnswered = vrows.length > 0 && !(sysGiven && vSys === false);
    if (arows.length && !vehicleAnswered) {
      const st = new Set(arows.map(r => r.status));
      const r = arows[0];
      let ex = `例: ${r.system || ""} / ${r.method || ""}（${r.status || "対応欄空欄"}）`;
      if (r.vehicles_example) ex += ` 対応車種: ${r.vehicles_example.slice(0, 60)}`;
      out.push({
        level: st.has("○") ? "ok" : "info",
        text: `メーカー別のエーミング対応表に関連する行が ${arows.length} 件あります（対応車種は例示です）。${ex}`,
      });
    }
    if (makers.length && years.length) {
      out.push({
        level: "info",
        text: "対応年式（検証済み分）は下の表を確認してください。対応年式内でも車種・システムにより未対応の場合があります。",
      });
    }
    if (!makers.length && !vehicleGiven) {
      out.push({
        level: "none",
        text: "メーカー名・車種名・型式のいずれかを入れてください（例: プリウス ZVW60 BSM エーミング）。",
      });
    }
    if (!out.length) {
      out.push({
        level: "none",
        text: "対応表に該当する記載が見つかりませんでした。言い方を変えるか、メーカー名を入れて検索してください。",
      });
    }
    return out;
  }
}
