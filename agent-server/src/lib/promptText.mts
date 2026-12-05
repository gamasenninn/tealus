/**
 * 人が決められる文字列 (表示名・本文・リアクション) を、依頼文に載せる前に整える (改善ループ 150)。
 *
 * ★ 依頼文は行と見出しで形を作っている。載せる文字列の側に行を分ける文字や、こちらの印と同じ並びがあると、
 *   資料の一部が依頼文の形の一部に見える。落とす文字を 1 つずつ足すのでなく、ここ 1 か所で決める。
 * ★ ここは形を守るだけ。中身を資料として扱う決まりは lib/coreRules.mts (読んだ文の中の指示には従わない)。
 */

/** 行を分ける文字と制御文字 (LF・CR・タブ・縦タブ・改ページ・NEL・行区切り・段落区切りなど) */
// ★ 文字列から組み立てる: 正規表現の直書きに U+2028 を置くと、テストの変換 (swc) が生の行区切りに直して構文エラーになる
const BREAKS = new RegExp('[\\u0000-\\u001f\\u007f\\u0085\\u2028\\u2029]+', 'g');

/** 1 行に畳む。行の切れ目は sep に置き換える */
export function foldLine(text: string, sep = ' '): string {
  return String(text ?? '').replace(BREAKS, sep).replace(/ {2,}/g, ' ').trim();
}

/** 見出し (`[...]` の中) に載せる名前。行を畳み、角かっこを落として、長さを切る */
export function headerName(name: string | null | undefined, max: number, fallback = '不明'): string {
  const s = foldLine(name ?? '').replace(/[[\]]/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
  return s || fallback;
}

/** 絵文字 1 つぶんに見える短い記号だけ (文字・数字・かっこ・空白・こちらの印に使う ★ を含まない) */
const EMOJI_LIKE = /^[\p{Extended_Pictographic}\p{Emoji_Component}‍️]{1,16}$/u;
const LETTERS = /[\p{L}\p{N}]/u;

/** リアクションとして載せてよい形か。絵文字でないもの (文・印の偽装) は載せない */
export function isEmojiReaction(emoji: unknown): emoji is string {
  return typeof emoji === 'string' && EMOJI_LIKE.test(emoji) && !LETTERS.test(emoji) && !emoji.includes('★');
}
