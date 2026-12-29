/**
 * 固有名詞の読みを TTS の前段で当てる (#446)
 *
 * ★ なぜ要るか: OpenAI TTS は「鹿沼」を **シカヌマ** と読む (★★ Aivis は カヌマ と読める)。
 *   ★★★ `instructions` で読みを指示しても直らないことを実測済み (2026-09-17)。
 *   → ★ **本文を書き換えるしかない。** ★★ ただし **TTS に渡す文だけ**。保存される本文は変えない。
 *
 * ★★★★★ **一括置換は採らない。**
 *   記憶に「決定論の前段補正は精度≈0%」の実績がある。辞書には読みが 259 語ぶん在るが、
 *   ★ **全部入れると「文脈で読みが変わる固有名詞」を踏む** (★★ 大島=おーしま / 上谷=うえたに /
 *   三瓶=さんべ / 東海林=しょうじ —— 別の意味で同じ字が出たとき、固有名詞の読みを押し付ける)。
 *   → ★★★ **聞いて「読み違える」と確かめた語だけ**を表に足す。★ 段 2 で 1 語ずつ広げる。
 *
 * ★★ これは tealus で **初めての「部分一致の置換器」**になる。
 *   ★★★ それまでは消費 5 経路とも LLM prompt で、決定論の置換は 1 つも無かった。
 *   ★ だから ガード (長い語優先 / 数字除外 / 1 文字除外) と **置換ログ**を最初から入れる。
 *
 * @module lib/tts-reading
 */
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './logger.mts';

/**
 * ★★★★ 置換表 —— **聞いて読み違えると確かめた語だけ** (#446)。
 *
 * ★ 足してよいのは「**実際に聞いて読み違えると確かめた語**」だけ。★★ 推測で足さない。
 *
 * ★★★ 表の中身は**その会社の人名・地名**なので repo に置かない (2026-12-30、全体監査。この repo は PUBLIC)。
 *   実物は `agent-server/config/tts-reading.json` (gitignore 済み)、形の見本は `tts-reading.example.json`。
 *   置き場は `TTS_READING_HINTS_PATH` で替えられる。★ ファイルが無ければ表は空 (= 何も置き換えない)。
 *   ★ 読むのは起動のとき 1 回だけ。足したら agent-server の再起動で効く。
 *
 * ★★ 2026-09-17 段 2 の実測が効いた —— ★★★★ **字面の難しさと 読み違えは一致しない**:
 * ```
 * ★ 候補 19 語 (bot の投稿 30 日で出現する上位 30 語のうち漢字を含むもの = 出現の 66%)
 * ★★ 読み違えたのは **4 語だけ** (人名 3・姓 1) = ★ 21%
 * ★★★ 「難しそう」と予想した語 (珍しい読みの名前 2 つ) は **正しく読めていた**
 * ★★★★ 逆に、予想していなかった姓 1 つが **読み違えていた**
 * ★★★★★ → 予想で足さない。**聞いてから足す** の根拠がこれ
 * ```
 */
export const READING_HINTS_PATH = process.env.TTS_READING_HINTS_PATH
  || path.join(import.meta.dirname, '../../config/tts-reading.json');

/**
 * 表をファイルから読む。★ 無い・壊れている・形が違う → 空の表 (読み上げは止めない)。
 * ★ 値が文字列の組だけを残す (`_comment` などの説明の欄は捨てる)。
 */
export function loadReadingHints(file: string = READING_HINTS_PATH): Record<string, string> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {};   // ★ 無いのは普通 (採用者の既定)。黙って空の表
  }
  try {
    const parsed: unknown = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn(`[tts-reading] 読みの表の形が違うので使いません (語と読みの組の JSON にする): ${file}`);
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k.startsWith('_')) continue;
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    logger.warn(`[tts-reading] 読みの表が JSON として読めないので使いません: ${file}`);
    return {};
  }
}

export const READING_HINTS: Record<string, string> = loadReadingHints();
if (Object.keys(READING_HINTS).length) logger.info(`[tts-reading] 読みの表 ${Object.keys(READING_HINTS).length} 語`);

/**
 * ★ 形で当てる規則 (2026-09-26)。★★ 語の表 (READING_HINTS) と同じく **聞いて確かめたものだけ**。
 *   一覧はテストで固定してある (`ttsReading.test.mts` の「形の規則も…」)。
 *
 * ★ 数字 + 俵: Gemini TTS が「7俵」を「ななたま」と読んだ (Flash / Lite 3 回中 2 回)。
 *   「7ヒョウ」にすると Lite で 3 回とも「ななひょう」(利用者が聞いて確認)。
 *   ★★ 「俵」1 文字を語の表に入れると 米俵 / 土俵 を壊すので、**数字の直後だけ**。
 *   ★★★ 聞いて確かめたのは 7 だけ。3俵 (さんびょう) 等の音の変化は当てていない (「たま」よりはよい)。
 */
export interface ReadingPattern {
  label: string;
  reading: string;
  pattern: RegExp;
  replacement: string;
}

export const READING_PATTERNS: ReadingPattern[] = [
  { label: '数字+俵', reading: '数字+ヒョウ', pattern: /([0-9０-９]+)俵/g, replacement: '$1ヒョウ' },
];

export interface AppliedHint {
  term: string;
  reading: string;
  count: number;
}

export interface ReadingResult {
  text: string;
  /** ★ 何をいくつ置換したか。★★ 黙って書き換えないための記録 */
  applied: AppliedHint[];
}

/** ★ 数字だけの語は対象外 (★★ 「44」が term として登録されており、30 日で 292 回当たっていた) */
const NUMERIC_ONLY = /^[0-9０-９]+$/;

/**
 * 読みを当てる。★ 表に在る語だけが変わり、★★ 他は 1 文字も変わらない。
 *
 * ★★★ 長い語から順に当てる —— ★ 包含 (鹿沼 ⊂ 鹿沼梱包) で短い方が先に当たると、
 *   表に在る長い語の読みが使われなくなる。
 */
export function applyReadingHints(
  text: string,
  hints: Record<string, string> = READING_HINTS,
  patterns: ReadingPattern[] = READING_PATTERNS,
): ReadingResult {
  if (!text) return { text: '', applied: [] };

  const terms = Object.keys(hints)
    .filter((t) => t.length >= 2)          // ★ 1 文字は substring 雑音が大きすぎる
    .filter((t) => !NUMERIC_ONLY.test(t))  // ★★ 数字だけは対象外
    .sort((a, b) => b.length - a.length);  // ★★★ 長い語が先

  let out = text;
  const applied: AppliedHint[] = [];
  for (const term of terms) {
    const count = out.split(term).length - 1;
    if (count === 0) continue;
    out = out.split(term).join(hints[term]);
    applied.push({ term, reading: hints[term], count });
  }
  // ★ 語の表の後に、形の規則を当てる (★★ 置き換えた数も同じ形で返す = 黙って書き換えない)
  for (const p of patterns) {
    const count = (out.match(p.pattern) || []).length;
    if (count === 0) continue;
    out = out.replace(p.pattern, p.replacement);
    applied.push({ term: p.label, reading: p.reading, count });
  }
  return { text: out, applied };
}
