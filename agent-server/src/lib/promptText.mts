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

/** 言葉の表 (organon・語彙) の見出し。依頼文の末尾に付く (lib/organonContext.mts・vocabContext.mts) */
const KNOWLEDGE_HEADS = ['## 業務 DB 検索時の参考', '## 業務語彙の正規化'];

/**
 * 記録に残す依頼文。末尾の言葉の表は字数だけにする (改善ループ 151)。
 * ★ 重い側は依頼文の全文を debug に残していて、1 行 2.4〜3.0 万字・うち 2.2 万字は毎回同じ言葉の表だった (記録の約 6 割)。
 *   表より前 (決まり・部屋の直近・質問) は調べるときに要るので、そのまま残す
 */
export function promptForLog(prompt: string): string {
  // ★ 表は必ず末尾に付くので、末尾側から探す (改善ループ 152)。質問や直近の投稿に同じ見出しが書いてあると、
  //   前から探す形ではそこで切れて、後ろの質問が記録に残らなかった
  const at = KNOWLEDGE_HEADS.map((h) => prompt.lastIndexOf(h)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (at === undefined) return prompt;
  return `${prompt.slice(0, at).trimEnd()}\n…(言葉の表 ${prompt.length - at} 字は省略)`;
}

// ★ 見えない文字 (つなぎ U+200D・絵文字の形の指定 U+FE0F・囲み U+20E3) は、文字列から組み立てる。
//   直書きすると見えない文字がファイルに入り、整形で消えても気づけない (改善ループ 152)
/** 絵文字に使う文字だけでできている (16 字まで) */
const EMOJI_CHARS = new RegExp('^[\\p{Extended_Pictographic}\\p{Emoji_Component}\\u200d\\ufe0f]{1,16}$', 'u');
/** 絵そのもの、または国旗の字を 1 つは含む (# や * だけの並びを絵文字と数えない) */
const HAS_PICTURE = new RegExp('[\\p{Extended_Pictographic}\\p{Regional_Indicator}]', 'u');
/** 数字・#・* の囲み文字 (1️⃣ など。投票に使う) */
const KEYCAP = new RegExp('^[0-9#*]\\ufe0f?\\u20e3$', 'u');
const LETTERS = /[\p{L}\p{N}]/u;

/**
 * リアクションとして載せてよい形か。絵文字でないもの (文・印の偽装) は載せない。
 * ★ 改善ループ 152: 数字の囲み文字 (1️⃣〜9️⃣) は載せる。最初は「数字を含むもの」として落としていて、投票の票が AI から見えなかった
 */
export function isEmojiReaction(emoji: unknown): emoji is string {
  if (typeof emoji !== 'string') return false;
  if (KEYCAP.test(emoji)) return true;
  return EMOJI_CHARS.test(emoji) && HAS_PICTURE.test(emoji) && !LETTERS.test(emoji) && !emoji.includes('★');
}
