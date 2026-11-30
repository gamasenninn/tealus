/**
 * 自動で投稿する仕組み (ルームトリガー docs/06・見張り docs/09) の共通の引き方。
 *
 * ★ リファクタリングループ 13 (11-30): 2 つの runner に同じ SQL が写してあった。
 *   印つきの最新の投稿は LIKE '%印%' で引いていて、設定の id に _ や % があると別の id の印にも当たった。
 *   見張りの「部屋が静か」は position() で引いていて、そちらに揃える (逃がしの要らない文字の一致)
 */
import { pool } from '../db/pool.mts';
import type { SenderContext } from './postAsUser.mts';

/** その名義が部屋に投稿した、印を含む最新の投稿 (消したものは除く)。無ければ null */
export async function lastPostWithMark(roomId: string, senderId: string, mark: string): Promise<{ content: string; created_at: Date } | null> {
  const { rows } = await pool.query<{ content: string; created_at: Date }>(
    `SELECT content, created_at FROM messages
      WHERE room_id = $1 AND sender_id = $2 AND is_deleted = false AND position($3::text in COALESCE(content, '')) > 0
      ORDER BY created_at DESC LIMIT 1`,
    [roomId, senderId, mark],
  );
  return rows[0] ?? null;
}

/** ★ 無効にした人の名義では投稿しない (改善ループ 39)。見つからない・無効なら null */
export async function resolveActiveSender(userId: string): Promise<SenderContext | null> {
  const { rows } = await pool.query<SenderContext>('SELECT id, display_name, avatar_url FROM users WHERE id = $1 AND is_active', [userId]);
  return rows[0] ?? null;
}
