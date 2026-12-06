/**
 * AI が道具 (tealus MCP の send_message) で、依頼された部屋へもう返事を送ったか (改善ループ 70、#649 B-4)。
 * 送っていれば、最後の自動の投稿を飛ばす (#292、2 通返さないため)。Light と Deep で使う。
 * ★ 以前は Light と Deep に同じ判定が別々に書いてあり、テストが 0 だった。
 * ★ tealus-mcp の send_message の返り値 ({"message":{"room_id":…}}) の形に頼っている。形が変わると黙って偽になるので、
 *   本番の記録と同じ形の例をテストに置いている
 */
export interface ToolCallItemLike {
  tool?: string;
  status?: string;
  result?: { content?: Array<{ text?: string } | unknown> } | null;
}

/**
 * 自分の部屋へ send_message で送った本文。送っていなければ (別の部屋・別の道具・失敗・結果が読めない) null。
 * 本文が結果に無いときは空文字 (送ったことは確か)
 */
export function ownRoomSentText(item: ToolCallItemLike | null | undefined, roomId: string): string | null {
  if (!item || item.tool !== 'send_message') return null;
  if (item.status && item.status !== 'completed') return null;
  try {
    const text = (item.result?.content?.[0] as { text?: string } | undefined)?.text;
    if (!text) return null;
    const parsed = JSON.parse(text) as { message?: { room_id?: unknown; content?: unknown } };
    if (parsed?.message?.room_id !== roomId) return null;
    return typeof parsed.message.content === 'string' ? parsed.message.content : '';
  } catch {
    return null;
  }
}

export function sentToOwnRoom(item: ToolCallItemLike | null | undefined, roomId: string): boolean {
  return ownRoomSentText(item, roomId) !== null;
}

/** ファイル・画像を部屋へ渡す道具 (答えが文でなく別の形で届く) */
const DELIVERY_TOOLS = new Set(['send_file', 'send_image', 'send_text_as_file', 'generate_and_send_image']);
/** 道具の呼び出しが「ファイル・画像を渡した」か (成功したものだけ) */
export function isDeliveryToolCall(item: ToolCallItemLike | null | undefined): boolean {
  if (!item || !item.tool || !DELIVERY_TOOLS.has(item.tool)) return false;
  if (item.status && item.status !== 'completed') return false;
  // ★ 改善ループ 154: tealus の道具は、断られたとき (渡せない種類・10MB 超) も status=completed のまま、本文を「エラー: …」/ isError で返す (#567)。
  //   これを「渡した」に数えると、「PDF は送れなかったので本文で共有しました。」のような短い答えが締めとみなされて捨てられる
  const result = item.result as { isError?: boolean; content?: Array<{ text?: string } | unknown> } | null | undefined;
  if (result?.isError) return false;
  const first = Array.isArray(result?.content) ? (result!.content.find((c) => typeof (c as { text?: unknown })?.text === 'string') as { text?: string } | undefined)?.text ?? '' : '';
  return !/^\s*エラー/.test(first);
}

/**
 * 途中経過か。短い文 (空白を除いて 80 字まで) で、次のどちらか:
 *   - 待ってもらう言い方がある (お待ち・少々・時間がかかる・分かり次第 …)
 *   - 調べる・確かめる・探す の語があり、かつ「答えの形」でない
 * 「答えの形」= 済んだ言い方 (〜ました。/ 〜ましたが、/ 〜たところ、/ 〜た結果、) のあとに、中身の文 (…です・…ます・…ません) が続く。
 *   例: 「確認しました。在庫は 3 台です。」「調べたところ、納品は 12 月 10 日の予定です。」「探しましたが、見つかりませんでした。」
 *
 * ★ 12-06 の経緯: 朝 (改善ループ 153) は語幹 (調べ・確認し・探し) だけで見ていて、過去形の短い答えまで途中経過に数え、
 *   締めの「以上です。」を 2 通目に出していた → 語を「これからやる形」(調べます・確認します…) に絞った。
 *   すると丁寧な言い方 (お調べします・確認しております・お探しします・確認してきます) が表から漏れ、そのあとの短い答えがまた
 *   捨てられた (157 の見直し)。言い方を並べ尽くすのは無理なので、語幹に戻し、答えの形のほうを外す。
 *   迷う形は途中経過の側に倒す (答えを捨てるより、締めの一言が 2 通目に出るほうが害が小さい)
 */
const WAIT = /お待ち|少々|しばらく|時間がかか|時間をください|お時間|分かり次第|後ほど|のちほど/;
const WORKING = /調べ|確認|探し|検索|チェック|取りかか|読み取り中|読み込み中|作業中|処理中|作成します|進めます|始めます|開始します|見てみ|対応します/;
const ANSWER_SHAPED = /(ました|ましたが|たところ|た結果)[、。].*(です|ます|ません|でした)/;
/** 最後の答えが「もう別の形で届けた」ことを言う締め */
const DONE_NOTE = /投稿しました|送りました|送信しました|お送りしました|添付しました|共有しました|回答しました/;
/** 空白を除いた文が、途中経過か */
export function isProgressNote(textWithoutSpaces: string): boolean {
  if (textWithoutSpaces.length === 0 || textWithoutSpaces.length > 80) return false;
  return WAIT.test(textWithoutSpaces) || (WORKING.test(textWithoutSpaces) && !ANSWER_SHAPED.test(textWithoutSpaces));
}

/** 文の数 (句点・感嘆符・疑問符で区切る)。締めの一言か、中身のある答えかを分けるのに使う */
function sentenceCount(textWithoutSpaces: string): number {
  return textWithoutSpaces.split(/[。！？!?]/).filter((part) => part.length > 0).length;
}

/** 最後の答えが、送った文の合計のこの倍より長ければ「答えの本体はまだ届いていない」とみなす */
const FINAL_IS_MAIN_RATIO = 1.5;

/**
 * 最後の答え (本文) は、AI が自分で部屋へ送った文でもう届いているか (2026-12-04 監査 4)。
 * 真なら最後の自動の投稿を飛ばす (2 通返さない)。
 *
 * ★ 以前は「1 回でも自分の部屋へ送ったら、中身を見ずに飛ばす」だった。AI が「いま調べています」と送ってから
 *   本当の答えを本文で返すと、答えが黙って捨てられた (利用者には「調べます」で止まって見える)。
 * 決め方:
 *   - 何も送っていない → 届いていない
 *   - 最後の答えが送った文に含まれている → 届いている
 *   - 最後の答えが、送った文の合計より十分長い (1.5 倍を超える) → 届いていない (送ったのは途中経過)
 *   - それ以外 (答えを自分で送って、最後は「投稿しました」などの一言・同じくらいの長さの言い直し) → 届いている
 *     ★ 迷う所は「飛ばす」側に倒す。本番ではこの形が多く (2026-11-20〜12-04 の 26 回中 8 回)、一言まで投稿すると毎回 2 通になる
 */
export function finalAlreadyDelivered(finalText: string, sentTexts: string[], deliveredFile = false): boolean {
  if (sentTexts.length === 0) return false;
  const norm = (t: string) => t.replace(/\s+/g, '');
  const final = norm(finalText);
  const sent = sentTexts.map(norm);
  if (!final) return true;
  if (sent.some((t) => t.includes(final))) return true;
  // ★ 12-05 小野さん判断: 送ったのが途中経過だけ (どれも短く「調べます」「お待ちください」の類) なら、答えは短くても届いていない。
  //   下の長さの決まりだけだと、答えが途中経過より短いとき (「在庫は 3 台です」) に必ず「届いている」になり、答えが捨てられた。
  //   最後が「添付しました」などの締めで、実際にファイル・画像を渡していれば (deliveredFile)、答えは別の形で届いているので飛ばす
  //   (締めとみなすのは短い文だけ。長い答えの中にたまたま「送りました」があっても、答えとして投稿する)
  // ★ 改善ループ 153: 締めの語だけで決めていたので、「見積もりは山田さんが昨日送りました。」のような短い本物の答えや、
  //   別の部屋へ送って「営業部の部屋に投稿しました。」と締める形が捨てられ、「確認します」で止まって見えた。渡した事実も見る
  // ★ 改善ループ 157: 締めとみなすのは 1 文だけのとき。「画像を送りました。在庫は 3 台です。」のように中身が続くなら、答えとして投稿する
  if (sent.every(isProgressNote)) return deliveredFile && final.length <= 60 && sentenceCount(final) <= 1 && DONE_NOTE.test(finalText);
  const sentTotal = sent.reduce((n, t) => n + t.length, 0);
  return final.length <= sentTotal * FINAL_IS_MAIN_RATIO;
}
