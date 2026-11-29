import type { Socket } from 'socket.io';
import { logger } from '../../utils/logger.mts';
import { pool } from '../../db/pool.mts';
import { isRoomMember } from '../../services/roomMembership.mts';
import { isUuid } from '../../utils/uuid.mts';
import { announceUnreadChanged } from '../../services/unreadChanged.mts';
import { countReads, advanceReadCursorAndListChanged } from '../../services/readCounts.mts';

interface ReadPayload {
  room_id?: string;
  message_ids?: string[];
}

/**
 * Handle message:read event (cursor-based)
 */
export function registerReadHandler(socket: Socket): void {
  socket.on('message:read', async (data: ReadPayload) => {
    // ★ 値の形を入口で確かめる (2026-10-01、null が例外になっていた)
    if (!data || typeof data !== 'object') return;
    const { room_id, message_ids } = data;
    logger.debug(`message:read user=${socket.user.id} room=${room_id} count=${message_ids?.length || 0}`);
    if (!room_id || !Array.isArray(message_ids) || message_ids.length === 0) return;

    try {
      // ★ メンバーでなければ既読位置を書かない (以前は部屋の ID だけで書け、既読数が増えた)
      if (!(await isRoomMember(room_id, socket.user.id))) return;

      // Find the latest message among the ones being read
      // ★ この部屋のメッセージだけ (別の部屋の ID で既読位置を進めない)
      const latestMsg = await pool.query<{ id: string; created_at: Date }>(
        `SELECT id, created_at FROM messages
         WHERE id = ANY($1::uuid[]) AND room_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [message_ids.filter(isUuid), room_id]
      );

      if (latestMsg.rows.length > 0) {
        // ★ 改善ループ 142 (承認 6): REST の既読と同じく、配るのは既読の位置が動いた範囲の投稿だけ。動かなければ配らない
        //   (画面は 2026-10-30 からこの口を使っていないが、同じ決まりにそろえておく)
        const changed = await advanceReadCursorAndListChanged(room_id, socket.user.id, latestMsg.rows[0].id, latestMsg.rows[0].created_at);
        if (changed.length > 0) {
          const counts = await countReads(room_id, changed);
          socket.to(room_id).emit('message:read', {
            room_id,
            read_counts: counts,
          });
        }
      }
      announceUnreadChanged(socket.user.id, room_id);   // ★ #532 自分の別の端末の一覧へ
    } catch (err) {
      logger.error('Socket message:read error:', err);
    }
  });
}
