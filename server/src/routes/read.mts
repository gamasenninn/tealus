import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import express from 'express';
import type { Request, Response } from 'express';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { requireMember } from '../middleware/roomAccess.mts';
import { isGuest } from '../utils/permissions.mts';
import { badIdMessage } from '../utils/uuid.mts';
import { isUuid } from '../utils/uuid.mts';
import { announceUnreadChanged } from '../services/unreadChanged.mts';
import { countReads, advanceReadCursor, advanceReadCursorAndListChanged } from '../services/readCounts.mts';
import { getIo } from '../io-registry.mts';

export const router = express.Router({ mergeParams: true });

router.use(authenticate);

/**
 * ★ #551 既読はお知らせの部屋ならメンバーでない人 (ゲストを除く) も付けられる。ホームのお知らせ (rooms.mts /announcements) と同じ決まり。
 *   以前はメンバーだけで、ホームで見ても 403 になり、未読の点が消えなかった (14 日で 57 件)。
 *   利用者の判断 (10-10): 部屋の「既読 N」にも数える。進められるのは公開された投稿の位置まで (res.locals.publishedOnly)
 */
async function requireMemberOrAnnouncementReader(req: Request, res: Response, next: () => void) {
  if (!isUuid(req.params.id)) return res.status(400).json({ error: badIdMessage(String(req.params.id)) });
  if (!isGuest(req.user)) {
    try {
      const r = await pool.query(
        `SELECT 1 FROM rooms WHERE id = $1 AND is_announcement = true
           AND NOT EXISTS (SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2)`,
        [req.params.id, req.user!.id]);
      if (r.rows.length > 0) { res.locals.publishedOnly = true; return next(); }
    } catch (err) {
      logger.error('Announcement read check error:', err);
      return res.status(500).json({ error: E.SERVER_ERROR });
    }
  }
  return requireMember(req, res, next);
}

/**
 * POST /api/rooms/:id/read
 * Mark messages as read (cursor-based).
 * Accepts message_ids array — advances cursor to the latest among them.
 * ★ 改善ループ 142: 部屋に配る「既読 N」は、位置が動いた範囲 (前の位置 < 時刻 <= 新しい位置、自分以外、新しい 50 件まで)
 */
router.post('/', requireMemberOrAnnouncementReader, async (req: Request, res: Response) => {
  const roomId = req.params.id;
  const userId = req.user!.id;
  const { message_ids } = req.body;

  if (!message_ids || !Array.isArray(message_ids) || message_ids.length === 0) {
    return res.status(400).json({ error: 'message_idsは必須です' });
  }

  try {
    // ★ #483 この部屋のメッセージだけ (socket の message:read と同じ)。ID の形でないものは捨てる (500 にしない)
    const latestMsg = await pool.query<{ id: string; created_at: Date }>(
      `SELECT id, created_at FROM messages
       WHERE id = ANY($1::uuid[]) AND room_id = $2
         AND ($3::boolean = false OR (is_published = true AND is_deleted = false))
       ORDER BY created_at DESC
       LIMIT 1`,
      [message_ids.filter(isUuid), roomId, Boolean(res.locals.publishedOnly)]
    );

    if (latestMsg.rows.length > 0) {
      // ★ 部屋を開いている人の「既読 N」へ (socket の message:read と同じ。ホームで読んだお知らせが投稿者の画面で動かなかった)
      // ★ 改善ループ 142 (承認 6): 配るのは既読の位置が動いた範囲の投稿だけ (送られた ID を全部ではない)。
      //   動かなければ配らない。画面は一番新しい 1 件だけを送ってくる
      const changed = await advanceReadCursorAndListChanged(
        String(roomId), userId, latestMsg.rows[0].id, latestMsg.rows[0].created_at, Boolean(res.locals.publishedOnly));
      if (changed.length > 0) {
        const counts = await countReads(String(roomId), changed);
        getIo().to(String(roomId)).emit('message:read', { room_id: String(roomId), read_counts: counts });
      }
    }

    announceUnreadChanged(userId, String(roomId));   // ★ #532
    res.json({ success: true });
  } catch (err) {
    logger.error('Mark read error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** 未読を数える境目。既読位置と入った時刻の新しい方 (どちらも無ければ 1970、docs/02) */
async function unreadSince(roomId: string, userId: string): Promise<Date> {
  const r = await pool.query<{ since: Date | null }>(
    `SELECT GREATEST(
       (SELECT last_read_at FROM room_read_cursors WHERE room_id = $1 AND user_id = $2),
       (SELECT joined_at FROM room_members WHERE room_id = $1 AND user_id = $2)
     ) AS since`,
    [roomId, userId],
  );
  return r.rows[0]?.since ?? new Date(0);
}

/**
 * POST /api/rooms/:id/read/all
 * Mark all messages in the room as read.
 */
router.post('/all', requireMember, async (req: Request, res: Response) => {
  const roomId = req.params.id;
  const userId = req.user!.id;

  try {
    // Count current unread
    // ★ 境目 (既読位置と入った時刻の新しい方、docs/02) を先に値で引いてから数える (改善ループ 13 回目)。
    //   副問い合わせのまま渡すと見積もりを誤り、1.2 万便の部屋で表全体を読んでいた (索引なら 0.1ms)
    const since = await unreadSince(String(roomId), userId);
    const unreadRes = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM messages m
       WHERE m.room_id = $1
         AND m.sender_id != $2
         AND m.is_deleted = false
         AND m.created_at > $3`,
      [roomId, userId, since]
    );

    // Advance cursor to the latest message
    const latest = await pool.query<{ id: string; created_at: Date }>(
      `SELECT id, created_at FROM messages
       WHERE room_id = $1 AND is_deleted = false
       ORDER BY created_at DESC
       LIMIT 1`,
      [roomId]
    );

    if (latest.rows.length > 0) {
      // ★ #553 新しいほうを残す (別の端末がより先まで読んでいたら戻さない)。ほかの 3 つの口と同じ関数 (改善ループ 69)
      await advanceReadCursor(pool, String(roomId), userId, latest.rows[0].id, latest.rows[0].created_at);
    }

    const count = unreadRes.rows[0].count;
    // ★ 「すべて既読」でも部屋を開いている人の「既読 N」へ配る (2026-10-30。以前は次の誰かの既読まで動かなかった)。
    //   今読んだ分のうち新しい 50 件まで
    if (count > 0) {
      const readNow = await pool.query<{ id: string }>(
        `SELECT id FROM messages WHERE room_id = $1 AND sender_id != $2 AND is_deleted = false AND created_at > $3
          ORDER BY created_at DESC LIMIT 50`,
        [roomId, userId, since]
      );
      const counts = await countReads(String(roomId), readNow.rows.map((r) => r.id));
      getIo().to(String(roomId)).emit('message:read', { room_id: String(roomId), read_counts: counts });
    }
    logger.info(`Mark all read: ${userId} in room ${roomId} (${count} messages)`);
    announceUnreadChanged(userId, String(roomId));   // ★ #532
    res.json({ success: true, count });
  } catch (err) {
    logger.error('Mark all read error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
