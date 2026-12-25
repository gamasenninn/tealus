/**
 * 聞き違いを機械で直す (docs/15 §3.5、2026-12-26 班の議論 3 回目・利用者が「本番に出してよい」)。
 *
 * organon が「聞き違い」と分けた語 (skos:hiddenLabel) だけを、整えた後の文 (formatted_text) で行き先に置き換える。
 *   - 元の文 (raw_text) は書き換えない (決まり ④)
 *   - 表は organon.ttl から作る。ファイルの更新時刻か大きさが変わったら作り直す (コードに語を写さない、docs/15 §7)
 *   - 既定 OFF (`TRANSCRIPTION_HEARD_FIX=1` で ON)。organon.ttl が無い・読めないときは何もしない (補正を止めない)
 *   - ログに語は書かない (会社の持ち物、決まり ⑥)。数だけは呼ぶ側が書く
 */
import fs from 'fs';
import { logger } from '../utils/logger.mts';
import { HONORIFICS } from '../../../shared/honorific.mts';
import { buildHeardFixTable, type HeardFixTable } from '../../scripts/organonDictProjection.mts';

export interface HeardFixResult {
  text: string;
  count: number;
}

function honorificAt(text: string, i: number): string | null {
  for (const h of HONORIFICS) if (text.startsWith(h, i)) return h;
  return null;
}

function trailingHonorific(s: string): string | null {
  for (const h of HONORIFICS) if (s.length > h.length && s.endsWith(h)) return h;
  return null;
}

/** 漢字・カタカナ (長音を含む)・英数字。前後にこれが続くと、聞き違いはもっと長い語の一部かもしれない */
const WORD_CHAR = /[\p{Script=Han}\p{Script=Katakana}ー々A-Za-z0-9Ａ-Ｚａ-ｚ０-９]/u;

/**
 * 語の切れ目か。★ 3,000 便の試し (2026-12-26) で、短い聞き違いが別の地名・別の姓の中で当たった。
 * 前の字が漢字・カタカナなら直さない。後ろは、聞き違いが敬称で終わらないときだけ見る
 * (ひらがなは助詞などで前後に付くので、切れ目と見る)。サロゲートの字 (𠮷 など) は 2 つで 1 字として見る
 */
function charBefore(text: string, i: number): string {
  if (i <= 0) return '';
  const lo = text.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) return text.slice(i - 2, i);
  return text[i - 1];
}

function charAt(text: string, i: number): string {
  const cp = text.codePointAt(i);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function atWordBoundary(text: string, i: number, heard: string): boolean {
  const before = charBefore(text, i);
  if (before && WORD_CHAR.test(before)) return false;
  const after = i + heard.length;
  if (!trailingHonorific(heard) && after < text.length && WORD_CHAR.test(charAt(text, after)) && !honorificAt(text, after)) return false;
  return true;
}

/** 位置 i から始まる聞き違い heard が、もっと長い正しい語の一部として出ているか */
function insideGuard(text: string, i: number, heard: string, guards: string[]): boolean {
  for (const g of guards) {
    if (g.length <= heard.length) continue;
    let k = g.indexOf(heard);
    while (k >= 0) {
      const start = i - k;
      if (start >= 0 && text.startsWith(g, start)) return true;
      k = g.indexOf(heard, k + 1);
    }
  }
  return false;
}

/**
 * 整えた後の文に表を当てる (純粋な関数)。左から 1 回だけ見て、その位置では長い聞き違いから当てる。
 * 置き換えた後の文はもう一度見ない。当たらなければ 1 文字も変えない。
 */
export function applyHeardFixes(text: string, table: HeardFixTable): HeardFixResult {
  if (!text || !table.rules.length) return { text, count: 0 };
  let out = '';
  let count = 0;
  let i = 0;
  while (i < text.length) {
    let hit = null as null | { heard: string; to: string };
    for (const r of table.rules) {   // rules は長い順
      if (text.startsWith(r.heard, i) && atWordBoundary(text, i, r.heard) && !insideGuard(text, i, r.heard, table.guards)) { hit = r; break; }
    }
    if (!hit) { out += text[i]; i += 1; continue; }
    const after = i + hit.heard.length;
    let to = hit.to;
    const toH = trailingHonorific(to);
    const heardH = trailingHonorific(hit.heard);
    if (toH && honorificAt(text, after)) to = to.slice(0, -toH.length);       // 「さんさん」にしない
    else if (heardH && !toH) to = to + heardH;                                   // 聞き違いの敬称を残す
    out += to;
    count += 1;
    i = after;
  }
  return { text: out, count };
}

let cache: { path: string; mtimeMs: number; size: number; table: HeardFixTable | null } | null = null;

function tableFor(ttlPath: string): HeardFixTable | null {
  let st: fs.Stats;
  try { st = fs.statSync(ttlPath); } catch { return null; }
  if (cache && cache.path === ttlPath && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.table;
  let table: HeardFixTable | null = null;
  try {
    table = buildHeardFixTable(fs.readFileSync(ttlPath, 'utf8'));
    const s = table.skipped;
    logger.info(`[heard-fix] table built: ${table.rules.length} rules (skipped noTarget=${s.noTarget} badTarget=${s.badTarget} conflict=${s.conflict} confusable=${s.confusable} correctWord=${s.correctWord} shortKana=${s.shortKana})`);
  } catch (err) {
    // ★ エラー文は出さない (n3 の文法エラーは読めなかった字句 = 会社の語を含みうる、決まり ⑥)。種類だけ
    logger.warn(`[heard-fix] organon.ttl を読めないので直さない (${err instanceof Error ? err.name : typeof err})`);
  }
  cache = { path: ttlPath, mtimeMs: st.mtimeMs, size: st.size, table };
  return table;
}

/** スイッチと organon.ttl を見て直す。OFF・ファイル無し・読めないときは元の文をそのまま返す */
export function heardFixFor(text: string): HeardFixResult {
  if (process.env.TRANSCRIPTION_HEARD_FIX !== '1') return { text, count: 0 };
  const ttlPath = process.env.ORGANON_TTL_PATH;
  if (!ttlPath || !text) return { text, count: 0 };
  const table = tableFor(ttlPath);
  return table ? applyHeardFixes(text, table) : { text, count: 0 };
}

/**
 * 保存する前の formatted_text に当てる (整形した便・短くて整形を飛ばした便の両方から呼ぶ)。
 * 直したら数だけを記録に残す。★ 何が起きても元の文を返す (補正を止めない)
 */
export function fixFormattedText(messageId: string, text: string): string {
  try {
    const r = heardFixFor(text);
    if (r.count > 0) logger.info(`[heard-fix] message ${messageId}: ${r.count} replaced`);
    return r.text;
  } catch (err) {
    logger.warn(`[heard-fix] message ${messageId}: 直さずに進む (${err instanceof Error ? err.name : typeof err})`);
    return text;
  }
}

/** テスト用: 表の写しを捨てる */
export function __resetHeardFixCacheForTest(): void {
  cache = null;
}
