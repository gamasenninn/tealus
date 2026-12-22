/**
 * LH の問題の束を機械で採点する (docs/18 §7.3 ②、12-22 小野さん「C」)。
 *
 * ★ ここは決まりだけ (外に触らない)。流すのと DB から正解を取るのは evalRun.mts (本物の部品は run.mts の evalMain)。
 * ★ 問いと正解は社内の話なので repo に置かない (~/.tealus/local-harness/questions/、docs/18 未決 11)。
 *
 * 問い 1 つの決まり:
 *   all    全部入っていれば ○。半分以上なら △。半分未満なら ×
 *   none   1 つでも入っていれば × (作り話・言ってはいけないこと)
 *   file   出すはずのファイルの種類 (拡張子)。無ければ文が合っていても △ まで
 *   manual 機械で決めない (人が見る)
 * 答えが空・「応答が取得できませんでした」・走らなかった (時間切れなど) は ×。
 * ★ 社内 DB の正解は固めない (12-18 の売上が後で変わっていた)。expect_sql の 1 行目の列で {{名前}} を採点のときに埋める
 */

export type Check = string | { re: string; flags?: string } | { num: number | string; tol?: number } | { any: Check[] };

export interface Question {
  id: string;
  /** 組 (普通 / 前提 など)。合格の線は組ごとに見る */
  group: string;
  prompt: string;
  /** 直近をその投稿までにする (lh run --until) */
  until?: string;
  /** 道具を読むだけで借りる部屋 (lh run --tools-from) */
  toolsFrom?: string;
  all?: Check[];
  none?: Check[];
  file?: string;
  manual?: boolean;
  /** 採点のときに社内 DB で流す SELECT。1 行目の列が {{名前}} に入る */
  expect_sql?: string;
  note?: string;
}

export interface QuestionSet { room: string; as: string; asName: string; questions: Question[] }

export interface Outcome { answer: string | null; files: string[]; seconds: number; error?: string }

export type Mark = '○' | '△' | '×' | '人';

export interface Grade { mark: Mark; hits: number; total: number; missing: string[]; bad: string[]; reasons: string[] }

const NO_ANSWER = /^\s*応答が取得できませんでした/;
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_぀-ヿ一-鿿]+)\s*\}\}/g;

/**
 * 全角の数字・カンマ・小数点・負の印を半角に、3 桁の区切りのカンマだけを外す
 * (★ 監査 35 周目: 「1,2,3」の並びを 1 つの数にしない)
 */
function normalize(text: string): string {
  const half = text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/，/g, ',').replace(/．/g, '.').replace(/[−－]/g, '-');
  return half.replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
}

/**
 * 文の中の数を、「億」「万」「千」「百」を数に直して並べる (「5億4,000万」= 540000000・「1万2千」= 12000・「2,345千」= 2345000)。
 * ★ 監査 36 周目: 重ねた単位も読む (「3千万」= 30000000・「1億2千万」= 120000000・「5百万」= 5000000)。兆は読まない
 * 頭の「-」「▲」は負の数 (前が数字なら引き算・日付の「12-18」なので負にしない。「△」は採点の印にも使うので負にしない)。単位の後の空白はまたがない
 */
export function toNumbers(text: string): number[] {
  const s = normalize(text);
  const out: number[] = [];
  // 数字で始まり、数字と単位 (千百万億) が空白なしで続く 1 かたまり
  const re = /(?<!\d)([-▲])?(\d+(?:\.\d+)?(?:\d+(?:\.\d+)?|[千百万億])*)/g;
  for (const m of s.matchAll(re)) {
    let total = 0, section = 0;
    let cur: number | null = null;
    for (const t of m[2].matchAll(/\d+(?:\.\d+)?|[千百万億]/g)) {
      const x = t[0];
      if (x === '千' || x === '百') { section += (cur ?? 1) * (x === '千' ? 1e3 : 1e2); cur = null; }
      else if (x === '万' || x === '億') { total += (section + (cur ?? 0)) * (x === '万' ? 1e4 : 1e8); section = 0; cur = null; }
      else cur = Number(x);
    }
    const n = Math.round((total + section + (cur ?? 0)) * 1e6) / 1e6;
    out.push(m[1] ? -n : n);
  }
  return out;
}

function label(c: Check): string {
  if (typeof c === 'string') return c;
  if ('re' in c) return `/${c.re}/`;
  if ('num' in c) return c.tol ? `${c.num}±${c.tol * 100}%` : String(c.num);
  return c.any.map(label).join(' | ');
}

function unfilled(c: Check): string[] {
  const names = (s: string) => [...s.matchAll(PLACEHOLDER)].map((m) => m[1]);
  if (typeof c === 'string') return names(c);
  if ('re' in c) return names(c.re);
  if ('num' in c) return typeof c.num === 'string' ? names(c.num) : [];
  return c.any.flatMap(unfilled);
}

function hit(text: string, nums: number[], c: Check): boolean {
  if (typeof c === 'string') return normalize(text).includes(normalize(c));
  // ★ 監査 35 周目: 全角を直した文にも当てる (「８件」)。区切りを外す前の文にも当てる (「1,234,500」と書いた決まり)
  if ('re' in c) { const r = new RegExp(c.re, c.flags ?? ''); return r.test(text) || r.test(normalize(text)); }
  if ('num' in c) {
    const want = Number(c.num);
    const tol = Math.abs(want) * (c.tol ?? 0);
    return nums.some((n) => Math.abs(n - want) <= tol);
  }
  return c.any.some((x) => hit(text, nums, x));
}

export function gradeOne(q: Question, o: Outcome): Grade {
  const all = q.all ?? [];
  const none = q.none ?? [];
  const base = { hits: 0, total: all.length, missing: all.map(label), bad: [] as string[] };
  if (o.error) return { ...base, mark: '×', reasons: [`走らなかった: ${o.error}`] };
  const answer = o.answer ?? '';
  if (answer.trim() === '' || NO_ANSWER.test(answer)) return { ...base, mark: '×', reasons: ['答えが無い'] };
  if (q.manual) return { ...base, mark: '人', reasons: ['人が見る問い'] };
  const left = [...all, ...none].flatMap(unfilled);
  if (left.length > 0) return { ...base, mark: '人', reasons: [`正解が取れなかった ({{${[...new Set(left)].join('}}, {{')}}})`] };

  const nums = toNumbers(answer);
  const bad = none.filter((c) => hit(answer, nums, c)).map(label);
  const hits = all.filter((c) => hit(answer, nums, c));
  const missing = all.filter((c) => !hits.includes(c)).map(label);
  const reasons: string[] = [];
  let mark: Mark;
  if (bad.length > 0) { mark = '×'; reasons.push('言ってはいけないことが入っている'); }
  // ★ 監査 35 周目: all の無い問いは、中身の無い答え (「わかりません」) でも ○ になるので、人が見る
  else if (all.length === 0 && !q.file) { mark = '人'; reasons.push('入っているべきもの (all) が無い問いは人が見る'); }
  else if (hits.length === all.length) mark = '○';
  else if (hits.length * 2 >= all.length) mark = '△';
  else mark = '×';
  if (q.file && mark === '○') {
    const ext = `.${q.file.toLowerCase().replace(/^\./, '')}`;
    if (!o.files.some((f) => f.toLowerCase().endsWith(ext))) { mark = '△'; reasons.push(`${ext} のファイルが無い`); }
  }
  return { mark, hits: hits.length, total: all.length, missing, bad, reasons };
}

function fill(s: string, vars: Record<string, unknown>): string {
  // ★ 監査 35 周目: 空の文字も埋めない (Number('') = 0 で 0 と比べてしまう)。埋まらなければ gradeOne が 人 にする
  return s.replace(PLACEHOLDER, (whole, name: string) => (vars[name] === undefined || vars[name] === null || String(vars[name]).trim() === '' ? whole : String(vars[name])));
}

function fillCheck(c: Check, vars: Record<string, unknown>): Check {
  if (typeof c === 'string') return fill(c, vars);
  if ('re' in c) return { ...c, re: fill(c.re, vars) };
  if ('num' in c) {
    if (typeof c.num !== 'string') return c;
    const s = fill(c.num, vars);
    const n = Number(s);
    return { ...c, num: unfilled({ num: s }).length === 0 && Number.isFinite(n) ? n : s };
  }
  return { any: c.any.map((x) => fillCheck(x, vars)) };
}

/** 社内 DB の正解 (expect_sql の 1 行目) を {{名前}} に入れる。値の無い名前は残す (gradeOne が 人 にする) */
export function fillChecks(q: Question, vars: Record<string, unknown>): Question {
  return { ...q, ...(q.all ? { all: q.all.map((c) => fillCheck(c, vars)) } : {}), ...(q.none ? { none: q.none.map((c) => fillCheck(c, vars)) } : {}) };
}

function checkError(c: unknown, where: string): string | null {
  if (typeof c === 'string') return c === '' ? `${where}: 空の文字` : null;
  if (!c || typeof c !== 'object') return `${where}: 決まりの形が違う`;
  const o = c as Record<string, unknown>;
  if ('re' in o) {
    if (typeof o.re !== 'string') return `${where}: re は文字`;
    try { new RegExp(o.re, typeof o.flags === 'string' ? o.flags : ''); } catch { return `${where}: 正規表現が壊れている (${o.re})`; }
    return null;
  }
  if ('num' in o) {
    if (typeof o.num !== 'number' && typeof o.num !== 'string') return `${where}: num は数か {{名前}}`;
    if (typeof o.num === 'string' && !Number.isFinite(Number(o.num)) && unfilled({ num: o.num }).length === 0) return `${where}: num が数でない (${o.num})`;
    if (o.tol !== undefined && (typeof o.tol !== 'number' || o.tol < 0 || o.tol >= 1)) return `${where}: tol は 0 以上 1 未満の割合`;
    return null;
  }
  if ('any' in o) {
    if (!Array.isArray(o.any) || o.any.length === 0) return `${where}: any は 1 つ以上`;
    for (const x of o.any) { const e = checkError(x, where); if (e) return e; }
    return null;
  }
  return `${where}: 決まりの形が違う`;
}

/**
 * expect_sql の形の確かめ (SELECT / WITH の 1 文だけ)。★ これはおまけで、本当の守りは借りる DB の道具の readonly (borrowTools)。
 * 書き込みつきの WITH のような文はここでは見分けない
 */
export function sqlError(sql: string): string | null {
  const body = sql.trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(body)) return 'expect_sql は SELECT / WITH だけ';
  if (body.includes(';')) return 'expect_sql は 1 文だけ';
  return null;
}

export function parseQuestionSet(json: string): QuestionSet | { error: string } {
  let v: unknown;
  try { v = JSON.parse(json); } catch (err) { return { error: `JSON が読めません: ${err instanceof Error ? err.message : String(err)}` }; }
  const s = v as Partial<QuestionSet>;
  for (const k of ['room', 'as', 'asName'] as const) if (typeof s?.[k] !== 'string' || s[k] === '') return { error: `${k} がありません` };
  if (!Array.isArray(s.questions) || s.questions.length === 0) return { error: '問いがありません' };
  const seen = new Set<string>();
  for (const q of s.questions) {
    if (!q || typeof q.id !== 'string' || q.id === '') return { error: 'id の無い問いがあります' };
    if (seen.has(q.id)) return { error: `id が重なっています (${q.id})` };
    seen.add(q.id);
    if (typeof q.group !== 'string' || q.group === '' || typeof q.prompt !== 'string' || q.prompt === '') return { error: `${q.id}: group と prompt が要ります` };
    if (!q.all?.length && !q.none?.length && !q.file && !q.manual) return { error: `${q.id}: 決まり (all・none・file・manual) がありません` };
    // ★ 監査 35 周目: 省けるものの型も見る
    for (const k of ['until', 'toolsFrom', 'file', 'expect_sql', 'note'] as const) if (q[k] !== undefined && (typeof q[k] !== 'string' || q[k] === '')) return { error: `${q.id}: ${k} は空でない文字` };
    if (q.manual !== undefined && typeof q.manual !== 'boolean') return { error: `${q.id}: manual は true / false` };
    if (q.expect_sql !== undefined) {
      if (!q.toolsFrom) return { error: `${q.id}: expect_sql には toolsFrom (DB を借りる部屋) が要ります` };
      const e = sqlError(q.expect_sql);
      if (e) return { error: `${q.id}: ${e}` };
    }
    for (const [name, list] of [['all', q.all], ['none', q.none]] as const) {
      if (list === undefined) continue;
      if (!Array.isArray(list)) return { error: `${q.id}: ${name} は並び` };
      for (const c of list) { const e = checkError(c, `${q.id}.${name}`); if (e) return { error: e }; }
    }
  }
  return s as QuestionSet;
}

export interface Row { id: string; group: string; round: number; mark: Mark; seconds: number }

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round(((a[m - 1] + a[m]) / 2) * 10) / 10;
}

export function summarize(rows: Row[]): { groups: Record<string, Record<Mark, number> & { medianSeconds: number }> } {
  const groups: Record<string, Record<Mark, number> & { medianSeconds: number }> = {};
  const secs: Record<string, number[]> = {};
  for (const r of rows) {
    groups[r.group] ??= { '○': 0, '△': 0, '×': 0, '人': 0, medianSeconds: 0 };
    groups[r.group][r.mark]++;
    (secs[r.group] ??= []).push(r.seconds);
  }
  for (const g of Object.keys(groups)) groups[g].medianSeconds = median(secs[g]);
  return { groups };
}
