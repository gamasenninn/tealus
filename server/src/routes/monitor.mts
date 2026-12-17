/**
 * モニター画面の口 (docs/19 §6.1、#693、2026-12-17)。読むだけ。
 *
 * ★ 見せる範囲はどの口も db/queries/monitorScope.mts の 1 か所 (メンバーの部屋・1 対 1 でない・出さないでない)。管理者も同じ
 * ★ 投稿の行は部屋の履歴 (GET /api/rooms/:id/messages) と同じ形 + room_id・room_name。消した投稿は出さない
 * ★ ゲスト・役割なしは断る (新しい口は isStaff の段。docs/02「社内の人かの段」)
 */
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { isStaff, isAdmin } from '../utils/permissions.mts';
import { isUuid } from '../utils/uuid.mts';
import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import { parseLimit } from '../utils/queryLimit.mts';
import { formatLocalTime } from '../lib/localTime.mts';
import { monitorRoomIdsSql, listMonitorRooms } from '../db/queries/monitorScope.mts';
import { ROOM_MESSAGES_SELECT_FROM } from '../services/roomMessagesQuery.mts';
import { loadMonitorTerms } from '../services/monitorTerms.mts';
import { buildMonitorSummary, buildMonitorPosts, isMonitorPostRange } from '../services/monitorSummary.mts';
import { attachMedia, attachReplies, attachForwards, attachTranscriptions, attachLinkPreviews, attachReactions, attachTags, attachStamps, type AttachableMessage } from '../services/messageAttachments.mts';

export const router = express.Router();

export const MONITOR_RECENT_DEFAULT = 80;
export const MONITOR_RECENT_MAX = 200;
export const MONITOR_CONTEXT_MAX = 20;

interface Row extends AttachableMessage { room_id: string; created_at: Date; is_deleted: boolean; room_name?: string | null }

router.use(authenticate, (req: Request, res: Response, next: NextFunction) => {
  if (!isStaff(req.user!)) return res.status(403).json({ error: 'この画面は使えません' });
  next();
});

/** 前後の件数: 0〜20、無い・数でないなら既定 (parseLimit は 0 を既定に戻すので使わない) */
export function parseContextCount(v: unknown, dflt: number): number {
  const n = parseInt(String(v), 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(n, 0), MONITOR_CONTEXT_MAX);
}

async function attachAll(rows: Row[], userId: string): Promise<void> {
  await attachMedia(rows);
  await attachReplies(rows);
  await attachForwards(rows);
  await attachTranscriptions(rows);
  await attachLinkPreviews(rows);
  await attachReactions(rows, userId);
  await attachTags(rows);
  await attachStamps(rows);
}
const withLocal = (rows: Row[]) => rows.map((m) => ({ ...m, created_at_local: formatLocalTime(m.created_at) }));

router.get('/rooms', async (req, res) => {
  try {
    res.json({ rooms: await listMonitorRooms(req.user!.id) });
  } catch (err) {
    logger.error('[monitor] rooms error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

router.get('/recent', async (req, res) => {
  const limit = parseLimit(req.query.limit, MONITOR_RECENT_DEFAULT, MONITOR_RECENT_MAX);
  try {
    const { rows } = await pool.query<Row>(
      `SELECT x.*, r.name AS room_name FROM (${ROOM_MESSAGES_SELECT_FROM}
        WHERE m.room_id IN (${monitorRoomIdsSql('$1')}) AND m.is_deleted = false
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $2) x JOIN rooms r ON r.id = x.room_id
       ORDER BY x.created_at DESC, x.id DESC`,
      [req.user!.id, limit]);
    await attachAll(rows, req.user!.id);
    res.json({ messages: withLocal(rows) });
  } catch (err) {
    logger.error('[monitor] recent error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

router.get('/context/:messageId', async (req, res) => {
  const { messageId } = req.params;
  const notFound = () => res.status(404).json({ error: 'メッセージが見つかりません' });
  if (!isUuid(messageId)) return notFound();
  const before = parseContextCount(req.query.before, 8);
  const after = parseContextCount(req.query.after, 4);
  const userId = req.user!.id;
  try {
    const focus = await pool.query<{ room_id: string; room_name: string | null }>(
      `SELECT m.room_id, r.name AS room_name FROM messages m JOIN rooms r ON r.id = m.room_id
        WHERE m.id = $2 AND m.is_deleted = false AND m.room_id IN (${monitorRoomIdsSql('$1')})`,
      [userId, messageId]);
    if (focus.rows.length === 0) return notFound();
    const { room_id: roomId, room_name: roomName } = focus.rows[0];
    const key = `(SELECT created_at, id FROM messages WHERE id = $2)`;
    const [older, rest] = await Promise.all([
      pool.query<Row>(`${ROOM_MESSAGES_SELECT_FROM}
        WHERE m.room_id = $1 AND m.is_deleted = false AND (m.created_at, m.id) < ${key}
        ORDER BY m.created_at DESC, m.id DESC LIMIT $3`, [roomId, messageId, before]),
      pool.query<Row>(`${ROOM_MESSAGES_SELECT_FROM}
        WHERE m.room_id = $1 AND m.is_deleted = false AND (m.created_at, m.id) >= ${key}
        ORDER BY m.created_at ASC, m.id ASC LIMIT $3`, [roomId, messageId, after + 1]),
    ]);
    const rows = [...older.rows.reverse(), ...rest.rows];
    await attachAll(rows, userId);
    res.json({ room: { id: roomId, name: roomName }, focus_id: messageId, messages: withLocal(rows) });
  } catch (err) {
    logger.error('[monitor] context error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** 様子のカード (docs/19 §4.4 ②)。数はその人の範囲の部屋だけ・管理者だけのカードは管理者にだけ */
router.get('/summary', async (req, res) => {
  try {
    res.json(await buildMonitorSummary(req.user!.id, isAdmin(req.user!)));
  } catch (err) {
    logger.error('[monitor] summary error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** 投稿の数の長い範囲 (docs/19 §4.5)。詳細で 3 か月・6 か月・1 年を選んだときだけ取る。数はその人の範囲の部屋だけ */
router.get('/posts', async (req, res) => {
  const range = req.query.range;
  if (!isMonitorPostRange(range)) return res.status(400).json({ error: 'range は 3m・6m・1y のどれかにしてください' });
  try {
    res.json(await buildMonitorPosts(req.user!.id, range));
  } catch (err) {
    logger.error('[monitor] posts error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

router.get('/terms', (_req, res) => {
  try {
    res.json(loadMonitorTerms());
  } catch (err) {
    logger.error('[monitor] terms error:', err);
    res.json({ terms: [], links: [] });   // 辞書が読めなくても画面は止めない (図を出さないだけ)
  }
});
