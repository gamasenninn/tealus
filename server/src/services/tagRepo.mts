/**
 * タグの引き方・作り方 (リファクタリングループ 35、12-01)。
 *
 * ★ routes/tags.mts に「名前で探して無ければ作る」が 2 か所 (部屋のタグの作成・投稿へのタグ付け)、
 *   「投稿のタグの一覧」が 2 か所 (知らせ・GET) 写されていた。
 * ★ 探してから作る 2 手だったので、同時に同じ名前で来ると遅れた方が重複の制約 (tags の room_id, name) に当たって 500 を返した。
 *   ON CONFLICT で 1 手にする (投稿へのタグ付けも message_tags の主キーで同じ)
 */
import { pool } from '../db/pool.mts';
import { requesterRoomCondition } from './requesterScope.mts';

export interface TagRecord {
  id: string;
  room_id: string;
  name: string;
  is_todo: boolean;
  created_by: string | null;
  created_at: Date;
}

/**
 * 部屋のタグを名前で探し、無ければ作る。created は今回作ったか。
 * ★ is_todo は作るときだけ使う (既にあるタグの印は変えない。以前と同じ)
 */
export async function findOrCreateTag(roomId: string, name: string, userId: string, isTodo = false): Promise<{ tag: TagRecord; created: boolean }> {
  // 作るのが空振りしてから引くまでの間に、そのタグが消されることがある (部屋のタグの削除)。そのときはもう 1 回作る
  for (let attempt = 0; attempt < 2; attempt++) {
    const inserted = await pool.query<TagRecord>(
      `INSERT INTO tags (room_id, name, is_todo, created_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (room_id, name) DO NOTHING RETURNING *`,
      [roomId, name, isTodo, userId]
    );
    if (inserted.rows.length > 0) return { tag: inserted.rows[0], created: true };
    const existing = await pool.query<TagRecord>('SELECT * FROM tags WHERE room_id = $1 AND name = $2', [roomId, name]);
    if (existing.rows.length > 0) return { tag: existing.rows[0], created: false };
  }
  throw new Error(`タグ「${name}」を作れませんでした (作るたびに消された)`);
}

/** 投稿にタグを付ける。付けたら true、既に付いていれば false (同時に来ても主キーで 1 つ) */
export async function attachTagToMessage(messageId: string, tagId: string, userId: string): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO message_tags (message_id, tag_id, created_by) VALUES ($1, $2, $3)
     ON CONFLICT (message_id, tag_id) DO NOTHING`,
    [messageId, tagId, userId]
  );
  return (r.rowCount ?? 0) > 0;
}

/** 投稿に付いているタグ (済み・優先度つき、名前の順) */
export async function tagsOfMessage(messageId: string): Promise<Array<TagRecord & { is_done: boolean; priority: number }>> {
  const result = await pool.query<TagRecord & { is_done: boolean; priority: number }>(
    `SELECT t.*, mt.is_done, mt.priority FROM tags t
     JOIN message_tags mt ON mt.tag_id = t.id
     WHERE mt.message_id = $1
     ORDER BY t.name`,
    [messageId]
  );
  return result.rows;
}

/**
 * 使用回数を数えるときの結合 (リファクタリングループ 38、12-01)。tags を t として、mt.message_id を数える。
 * ★ 消した投稿のタグは数えない。投稿はソフト削除なので message_tags は残り、5 つの口が消えた投稿も数えていた
 *   (部屋のタグ一覧・候補・TODO タグ・全部屋の集計・bot の集計)
 */
export const LIVE_TAG_USES_JOIN =
  'LEFT JOIN (message_tags mt JOIN messages tagged ON tagged.id = mt.message_id AND NOT tagged.is_deleted) ON mt.tag_id = t.id';

/**
 * 自分が入っている部屋のタグの使われ方 (名前ごとの件数、多い順)。人の口 (GET /api/tags/all) と bot の口 (GET /api/bot/tags) が使う
 * ★ 構造改善 6-1 (2026-12-03): 2 つの口に同じ SQL の写しがあった。bot の口は頼んだ人 (#564) が入っている部屋に絞る
 * @param requesterId bot の口で頼んだ人。null なら絞らない (人の口)
 */
export async function listTagUsage(userId: string, limit: number, requesterId: string | null = null, hideLocalOnly = false): Promise<Array<{ name: string; is_todo: boolean; total_usage: number }>> {
  const { rows } = await pool.query<{ name: string; is_todo: boolean; total_usage: number }>(
    `SELECT t.name, t.is_todo, COUNT(mt.message_id)::int AS total_usage
       FROM tags t
       JOIN room_members rm ON rm.room_id = t.room_id AND rm.user_id = $1
       ${LIVE_TAG_USES_JOIN}
       WHERE ($3::uuid IS NULL OR ${requesterRoomCondition('t.room_id', 3, hideLocalOnly)})   -- ★ #564
       GROUP BY t.name, t.is_todo
       ORDER BY total_usage DESC
       LIMIT $2`,
    [userId, limit, requesterId]);
  return rows;
}
