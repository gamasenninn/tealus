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
export function finalAlreadyDelivered(finalText: string, sentTexts: string[]): boolean {
  if (sentTexts.length === 0) return false;
  const norm = (t: string) => t.replace(/\s+/g, '');
  const final = norm(finalText);
  const sent = sentTexts.map(norm);
  if (!final) return true;
  if (sent.some((t) => t.includes(final))) return true;
  const sentTotal = sent.reduce((n, t) => n + t.length, 0);
  return final.length <= sentTotal * FINAL_IS_MAIN_RATIO;
}
