import { pool } from '../db/pool.mts';
import type { MediaRow, LinkPreviewRow } from '../types.mts';

/** 返信元メッセージ (voice transcription fallback 付き) */
export interface ReplyMessageRow {
  id: string;
  content: string | null;
  type: string;
  sender_id: string;
  sender_display_name: string;
  transcription_text: string | null;
  transcription_raw: string | null;
  is_deleted: boolean;
}

/** 引用の SELECT 列 (selectReplies が使う。一覧の attachReplies と 1 件の fetchReplyMessage はどちらもそこを通る) */
export const REPLY_SELECT = `m.id, m.content, m.type, m.sender_id, m.is_deleted, u.display_name AS sender_display_name,
            vt.formatted_text AS transcription_text, vt.raw_text AS transcription_raw`;

/**
 * 引用を画面に出せる形にする。
 * ★ #501 削除済みなら本文も文字起こしも返さない。音声は削除しても voice_transcriptions が残るので、
 *   ここで空にしないと「本文が空なら文字起こし」の代わりに消した中身が出る。
 * ★★ 同じ仕事を 2 か所に持たないよう、ここに 1 つだけ置く (selectReplies から使う)
 */
export function normalizeReply(r: ReplyMessageRow): ReplyMessageRow {
  if (r.is_deleted) {
    return { ...r, content: null, transcription_text: null, transcription_raw: null };
  }
  if (r.type === 'voice' && !r.content) {
    return { ...r, content: r.transcription_text || r.transcription_raw || null };
  }
  return r;
}

/** 転送元メッセージ (voice transcription fallback 付き) */
export interface ForwardMessageRow extends ReplyMessageRow {
  is_deleted: boolean;
  room_name: string | null;
  room_type: string;
}

/**
 * 引用元・転送元の引き方 (リファクタリングループ 34、12-01)。
 * ★ 1 件を引く fetchReplyMessage / fetchForwardMessage (配信のとき) は socket の受け口 (socket/handlers/message) にあり、
 *   一覧で付ける attachReplies / attachForwards と SQL・音声の差し替えを写しで持っていた。LINE・音声の投稿が socket の受け口から
 *   読み込む層の逆転にもなっていた。ここに 1 つずつ置く
 */
async function selectReplies(ids: string[]): Promise<ReplyMessageRow[]> {
  const result = await pool.query<ReplyMessageRow>(
    `SELECT ${REPLY_SELECT}
     FROM messages m
     JOIN users u ON u.id = m.sender_id
     LEFT JOIN LATERAL (
       SELECT formatted_text, raw_text FROM voice_transcriptions
       WHERE message_id = m.id ORDER BY version DESC LIMIT 1
     ) vt ON m.type = 'voice'
     WHERE m.id = ANY($1)`,
    [ids]
  );
  return result.rows.map(normalizeReply);
}

/** 転送元は消したものを出さない (#166)。音声は本文が無ければ文字起こし */
async function selectForwards(ids: string[]): Promise<ForwardMessageRow[]> {
  const result = await pool.query<ForwardMessageRow>(
    `SELECT m.id, m.content, m.type, m.sender_id, m.is_deleted,
            u.display_name AS sender_display_name,
            r.name AS room_name, r.type AS room_type,
            vt.formatted_text AS transcription_text, vt.raw_text AS transcription_raw
     FROM messages m
     JOIN users u ON u.id = m.sender_id
     JOIN rooms r ON r.id = m.room_id
     LEFT JOIN LATERAL (
       SELECT formatted_text, raw_text FROM voice_transcriptions
       WHERE message_id = m.id ORDER BY version DESC LIMIT 1
     ) vt ON m.type = 'voice'
     WHERE m.id = ANY($1) AND m.is_deleted = false`,
    [ids]
  );
  for (const r of result.rows) {
    if (r.type === 'voice' && !r.content) r.content = r.transcription_text || r.transcription_raw || null;
  }
  return result.rows;
}

/** 引用元 1 件 (配信に添える。#490)。無ければ null */
export async function fetchReplyMessage(replyToId: string): Promise<ReplyMessageRow | null> {
  return (await selectReplies([replyToId]))[0] ?? null;
}

/** 転送元 1 件 (#166、部屋の名前つき)。消したもの・無いものは null */
export async function fetchForwardMessage(forwardId: string): Promise<ForwardMessageRow | null> {
  return (await selectForwards([forwardId]))[0] ?? null;
}

/** voice_transcriptions の最新版 */
interface TranscriptionRow {
  message_id: string;
  raw_text: string | null;
  formatted_text: string | null;
  status: string;
  version: number;
}

/** link_previewsテーブルの行 */

/** リアクション集計行 (me = 現在ユーザーがリアクション済みか) */
interface ReactionRow {
  message_id: string;
  emoji: string;
  count: number;
  me: boolean;
}

/** message_tags 結合クエリの行 */
interface TagQueryRow {
  message_id: string;
  id: string;
  name: string;
  is_todo: boolean;
  is_done: boolean;
  priority: number | null;
}

/** メッセージに付与するタグ情報 */
interface MessageTag {
  id: string;
  name: string;
  is_todo: boolean;
  is_done: boolean;
  priority: number | null;
}

/** スタンプ情報行 */
interface StampRow {
  id: string;
  file_path: string;
  /** ★ #664 DB (008_stamps) では空を許す。画面の型 (client types.ts) も null を受ける */
  label: string | null;
  pack_id: string;
  pack_name: string;
}

/** attach 系関数が受け取る/変異させるメッセージ行 */
export interface AttachableMessage {
  id: string;
  type?: string | null;
  is_deleted?: boolean | null;
  content?: string | null;
  reply_to?: string | null;
  forwarded_from?: string | null;
  media?: MediaRow[];
  reply_to_message?: ReplyMessageRow | null;
  forwarded_from_message?: ForwardMessageRow | null;
  transcription?: TranscriptionRow | null;
  link_preview?: LinkPreviewRow | null;
  reactions?: ReactionRow[];
  tags?: MessageTag[];
  stamp?: StampRow | null;
  [key: string]: unknown;
}

/**
 * Attach media info to messages
 */
export async function attachMedia(messages: AttachableMessage[]): Promise<void> {
  if (messages.length === 0) return;
  // ★ #522 消した投稿にはファイルを付けない。削除は本文を空にするだけで message_media は残るので、
  //   ここで外さないと画面は「削除されました」と隠しても、ファイルの場所を配り続ける (normalizeReply と同じ考え方)
  const ids = messages.filter(m => !m.is_deleted).map(m => m.id);
  const result = await pool.query<MediaRow>(
    'SELECT * FROM message_media WHERE message_id = ANY($1)',
    [ids]
  );
  const map: Record<string, MediaRow[]> = {};
  for (const media of result.rows) {
    if (!map[media.message_id]) map[media.message_id] = [];
    map[media.message_id].push(media);
  }
  for (const msg of messages) {
    msg.media = map[msg.id] || [];
  }
}

/**
 * Attach reply_to message info (with voice transcription fallback)
 */
export async function attachReplies(messages: AttachableMessage[]): Promise<void> {
  const replyIds = messages.filter(m => m.reply_to).map(m => m.reply_to!);
  if (replyIds.length === 0) return;
  const map: Record<string, ReplyMessageRow> = {};
  for (const r of await selectReplies(replyIds)) map[r.id] = r;
  for (const msg of messages) {
    msg.reply_to_message = msg.reply_to ? (map[msg.reply_to] || null) : null;
  }
}

/**
 * Attach forwarded_from_message info (with voice transcription fallback)
 * For #166 message forward feature.
 * Excludes deleted messages (forwarded_from_message will be null).
 */
export async function attachForwards(messages: AttachableMessage[]): Promise<void> {
  // Always initialize forwarded_from_message to null
  for (const msg of messages) {
    msg.forwarded_from_message = null;
  }
  const forwardIds = messages.filter(m => m.forwarded_from).map(m => m.forwarded_from!);
  if (forwardIds.length === 0) return;
  const map: Record<string, ForwardMessageRow> = {};
  for (const r of await selectForwards(forwardIds)) map[r.id] = r;
  for (const msg of messages) {
    if (msg.forwarded_from) {
      msg.forwarded_from_message = map[msg.forwarded_from] || null;
    }
  }
}

/**
 * Attach transcription for voice messages
 */
export async function attachTranscriptions(messages: AttachableMessage[]): Promise<void> {
  // ★ #522 消した音声には文字起こしを付けない (voice_transcriptions は削除しても残る)
  const voiceIds = messages.filter(m => m.type === 'voice' && !m.is_deleted).map(m => m.id);
  if (voiceIds.length === 0) return;
  const result = await pool.query<TranscriptionRow>(
    `SELECT DISTINCT ON (message_id) message_id, raw_text, formatted_text, status, version
     FROM voice_transcriptions
     WHERE message_id = ANY($1)
     ORDER BY message_id, version DESC`,
    [voiceIds]
  );
  const map: Record<string, TranscriptionRow> = {};
  for (const t of result.rows) {
    map[t.message_id] = t;
  }
  for (const msg of messages) {
    if (msg.type === 'voice') {
      msg.transcription = map[msg.id] || null;
    }
  }
}

/**
 * Attach link previews
 */
export async function attachLinkPreviews(messages: AttachableMessage[]): Promise<void> {
  if (messages.length === 0) return;
  // ★ 消した投稿には付けない (attachMedia と同じ)。画面は見せないが、AI の道具はこの JSON をそのまま渡す (改善ループ 10-13)
  const ids = messages.filter(m => !m.is_deleted).map(m => m.id);
  const result = await pool.query<LinkPreviewRow>(
    'SELECT * FROM link_previews WHERE message_id = ANY($1)',
    [ids]
  );
  const map: Record<string, LinkPreviewRow> = {};
  for (const lp of result.rows) {
    map[lp.message_id] = lp;
  }
  for (const msg of messages) {
    msg.link_preview = map[msg.id] || null;
  }
}

/**
 * Attach reactions with current user's reaction status
 */
export async function attachReactions(messages: AttachableMessage[], userId: string): Promise<void> {
  if (messages.length === 0) return;
  const ids = messages.filter(m => !m.is_deleted).map(m => m.id);   // ★ 消した投稿には付けない
  const result = await pool.query<ReactionRow>(
    `SELECT message_id, emoji, COUNT(*)::int as count,
            BOOL_OR(user_id = $2) as me
     FROM message_reactions WHERE message_id = ANY($1)
     GROUP BY message_id, emoji ORDER BY MIN(created_at)`,
    [ids, userId]
  );
  const map: Record<string, ReactionRow[]> = {};
  for (const r of result.rows) {
    if (!map[r.message_id]) map[r.message_id] = [];
    map[r.message_id].push(r);
  }
  for (const msg of messages) {
    msg.reactions = map[msg.id] || [];
  }
}

/**
 * Attach tags to messages
 */
export async function attachTags(messages: AttachableMessage[]): Promise<void> {
  if (messages.length === 0) return;
  const ids = messages.filter(m => !m.is_deleted).map(m => m.id);   // ★ 消した投稿には付けない
  const result = await pool.query<TagQueryRow>(
    `SELECT mt.message_id, t.id, t.name, t.is_todo, mt.is_done, mt.priority
     FROM message_tags mt
     JOIN tags t ON t.id = mt.tag_id
     WHERE mt.message_id = ANY($1)
     ORDER BY t.name`,
    [ids]
  );
  const map: Record<string, MessageTag[]> = {};
  for (const r of result.rows) {
    if (!map[r.message_id]) map[r.message_id] = [];
    map[r.message_id].push({ id: r.id, name: r.name, is_todo: r.is_todo, is_done: r.is_done, priority: r.priority });
  }
  for (const msg of messages) {
    msg.tags = map[msg.id] || [];
  }
}

/**
 * Attach stamp info to stamp messages
 */
export async function attachStamps(messages: AttachableMessage[]): Promise<void> {
  const stampMsgs = messages.filter(m => m.type === 'stamp' && m.content);
  if (stampMsgs.length === 0) return;
  const stampIds = stampMsgs.map(m => m.content!);
  const result = await pool.query<StampRow>(
    `SELECT s.id, s.file_path, s.label, s.pack_id, sp.name AS pack_name
     FROM stamps s
     JOIN stamp_packs sp ON sp.id = s.pack_id
     WHERE s.id = ANY($1)`,
    [stampIds]
  );
  const map: Record<string, StampRow> = {};
  for (const r of result.rows) {
    map[r.id] = r;
  }
  for (const msg of stampMsgs) {
    msg.stamp = map[msg.content!] || null;
  }
}
