/**
 * 部屋の設定で選んだ送り主の投稿を読み上げる (2026-12-09、小野さん判断 A。docs/07 §3.4)
 *
 * ★ 自動の読み上げは、アシスタントが部屋に出した返事だけだった (botApi.pushMessage)。
 *   コードエージェントの班 (CC ブリッジ) の返事は本体に直接入るので、鳴らなかった (運転中に返事を耳で受けたい)。
 * ★ 班かどうかは見分けない。部屋の設定 (room_settings.json) の tts_read_senders に入っている利用者の、文字の投稿だけを読む。
 *   既定は空 = 今までどおり
 * ★ アシスタント自身の投稿は選ばれていても読まない (pushMessage が読んでいるので 2 回鳴る)
 */
import type { WebhookMessage } from '../types.mts';

export interface ReadSendersSettings { tts_read_senders?: unknown }

/** 先頭に並んだ宛先 (@cc-〇〇 / @アシスタント)。読んでも中身が無いので落とす。2 行目から後ろは触らない */
const LEADING_MENTIONS = /^(?:@\S+\s*)+/;

/** 読み上げる本文を返す。読まないときは null */
export function readAloudText(
  settings: ReadSendersSettings | null | undefined,
  message: WebhookMessage,
  botUserIds: ReadonlySet<string>,
): string | null {
  const list = settings?.tts_read_senders;
  if (!Array.isArray(list) || list.length === 0) return null;
  const senderId = message.sender?.id;
  if (!senderId || botUserIds.has(senderId) || !list.includes(senderId)) return null;
  if (message.type && message.type !== 'text') return null;
  const text = (message.content || '').replace(LEADING_MENTIONS, '').trim();
  return text || null;
}
