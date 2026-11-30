import { logger } from '../../utils/logger.mts';
import * as E from '../../constants/errors.mts';
import express from 'express';
import { pool } from '../../db/pool.mts';
import { resolveTimeZone } from '../../lib/localTime.mts';
import { parseLimit, parseOffset } from '../../utils/queryLimit.mts';
import { rejectBadUuidParam } from '../../utils/uuid.mts';

export const router = express.Router();
router.param('id', rejectBadUuidParam);   // ★ リファクタリングループ 18: 形の崩れた ID は DB に渡さず 400

/** GET /agent-logs のカウント行 */
interface CountRow {
  total: number;
}

/** GET /agent-stats の応答回数集計行 */
interface StatsRow {
  total_responses: number;
  today_responses: number;
  week_responses: number;
}

/** GET /agent-stats の平均応答時間行 */
interface AvgRow {
  avg_response_time_ms: number | null;
}

/**
 * GET /api/admin/agent-stats
 * エージェント稼働統計
 */
router.get('/agent-stats', async (req, res) => {
  try {
    // Bot ユーザーの ID 取得
    const bots = await pool.query<{ id: string }>('SELECT id FROM users WHERE is_bot = true');
    const botIds = bots.rows.map(b => b.id);
    if (botIds.length === 0) return res.json({ contexts: [], stats: {}, room_stats: [] });

    // agent_contexts（ルーム名付き）
    const ctxResult = await pool.query(
      `SELECT ac.*, u.display_name AS agent_name,
              r.name AS room_name, r.type AS room_type,
              partner.display_name AS partner_display_name
       FROM agent_contexts ac
       JOIN users u ON u.id = ac.agent_id
       LEFT JOIN rooms r ON r.id = ac.room_id
       LEFT JOIN LATERAL (
         SELECT u2.display_name FROM room_members rm2 JOIN users u2 ON u2.id = rm2.user_id
         WHERE rm2.room_id = r.id AND rm2.user_id != ac.agent_id LIMIT 1
       ) partner ON r.type = 'direct'
       ORDER BY ac.last_interaction_at DESC`
    );

    // 応答回数（全体、今日、今週）
    const statsResult = await pool.query<StatsRow>(
      `SELECT
        COUNT(*)::int AS total_responses,
        -- ★ #550 今日・今週は APP_TIMEZONE の暦で切る。以前は CURRENT_DATE (DB = UTC) で、日本時間 9:00 始まりになっていた
        COUNT(*) FILTER (WHERE created_at >= date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)::int AS today_responses,
        COUNT(*) FILTER (WHERE created_at >= date_trunc('week', now() AT TIME ZONE $2) AT TIME ZONE $2)::int AS week_responses
       FROM messages WHERE sender_id = ANY($1) AND is_deleted = false`,
      [botIds, resolveTimeZone()]
    );

    // 平均応答時間（直近100件: ユーザーメッセージ→次のBot応答の時間差）
    const avgResult = await pool.query<AvgRow>(
      `SELECT AVG(EXTRACT(EPOCH FROM (bot_msg.created_at - user_msg.created_at)) * 1000)::int AS avg_response_time_ms
       FROM (
         SELECT id, room_id, created_at,
                LEAD(id) OVER (PARTITION BY room_id ORDER BY created_at) AS next_id
         FROM messages WHERE room_id IN (SELECT room_id FROM agent_contexts) AND is_deleted = false
         ORDER BY created_at DESC LIMIT 500
       ) user_msg
       JOIN messages bot_msg ON bot_msg.id = user_msg.next_id
       WHERE user_msg.id IS NOT NULL
         AND bot_msg.sender_id = ANY($1)
         AND user_msg.next_id IS NOT NULL`,
      [botIds]
    );

    // ルーム別応答回数
    const roomResult = await pool.query(
      `SELECT m.room_id,
              COALESCE(r.name, partner.display_name, 'DM') AS room_name,
              COUNT(*)::int AS count,
              MAX(m.created_at) AS last_at
       FROM messages m
       LEFT JOIN rooms r ON r.id = m.room_id
       LEFT JOIN LATERAL (
         SELECT u2.display_name FROM room_members rm2 JOIN users u2 ON u2.id = rm2.user_id
         WHERE rm2.room_id = r.id AND rm2.user_id != m.sender_id LIMIT 1
       ) partner ON r.type = 'direct'
       WHERE m.sender_id = ANY($1) AND m.is_deleted = false
       GROUP BY m.room_id, r.name, r.type, partner.display_name
       ORDER BY count DESC`,
      [botIds]
    );

    res.json({
      contexts: ctxResult.rows,
      stats: {
        ...statsResult.rows[0],
        avg_response_time_ms: avgResult.rows[0]?.avg_response_time_ms || 0,
      },
      room_stats: roomResult.rows,
    });
  } catch (err) {
    logger.error('Admin agent-stats error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/admin/agent-logs?offset=0&limit=20&room_id=optional
 * エージェント応答ログ
 */
router.get('/agent-logs', async (req, res) => {
  const { offset = 0, limit = 20, room_id } = req.query;
  const limitNum = parseLimit(limit, 20, 100);
  const offsetNum = parseOffset(offset);   // ★ 改善ループ 146: 負の数で 500 だった

  try {
    const botIds = (await pool.query<{ id: string }>('SELECT id FROM users WHERE is_bot = true')).rows.map(b => b.id);
    if (botIds.length === 0) return res.json({ messages: [], total: 0 });

    const conditions = ['m.sender_id = ANY($1)', 'm.is_deleted = false'];
    const params: Array<string | string[] | number> = [botIds];
    let paramIdx = 2;

    if (room_id) {
      conditions.push(`m.room_id = $${paramIdx++}`);
      params.push(String(room_id));
    }

    const where = conditions.join(' AND ');

    const countResult = await pool.query<CountRow>(
      `SELECT COUNT(*)::int AS total FROM messages m WHERE ${where}`, params
    );

    const msgResult = await pool.query(
      `SELECT m.id, m.room_id, m.content, m.type, m.created_at,
              COALESCE(r.name, partner.display_name, 'DM') AS room_name
       FROM messages m
       LEFT JOIN rooms r ON r.id = m.room_id
       LEFT JOIN LATERAL (
         SELECT u2.display_name FROM room_members rm2 JOIN users u2 ON u2.id = rm2.user_id
         WHERE rm2.room_id = r.id AND rm2.user_id != m.sender_id LIMIT 1
       ) partner ON r.type = 'direct'
       WHERE ${where}
       ORDER BY m.created_at DESC
       LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      [...params, limitNum, offsetNum]
    );

    res.json({ messages: msgResult.rows, total: countResult.rows[0].total });
  } catch (err) {
    logger.error('Admin agent-logs error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** Bot 応答メッセージ行 (messages.* + room_name。ハンドラで使うカラムのみ型付け) */
interface BotMessageRow {
  room_id: string;
  created_at: Date;
  [key: string]: unknown;
}

/** 直前のユーザーメッセージ行 (messages.* + sender_display_name。ハンドラで使うカラムのみ型付け) */
interface QuestionRow {
  id: string;
  type: string;
  content: string | null;
  [key: string]: unknown;
}

/** 音声文字起こし行 */
interface TranscriptionRow {
  formatted_text: string | null;
  raw_text: string | null;
}

/**
 * GET /api/admin/agent-logs/:id/context
 * Bot 応答の前後コンテキスト（直前のユーザー質問）
 */
router.get('/agent-logs/:id/context', async (req, res) => {
  const { id } = req.params;

  try {
    // Bot の応答メッセージを取得
    const botMsg = await pool.query<BotMessageRow>(
      `SELECT m.*, COALESCE(r.name, partner.display_name, 'DM') AS room_name
       FROM messages m
       LEFT JOIN rooms r ON r.id = m.room_id
       LEFT JOIN LATERAL (
         SELECT u2.display_name FROM room_members rm2 JOIN users u2 ON u2.id = rm2.user_id
         WHERE rm2.room_id = r.id AND rm2.user_id != m.sender_id LIMIT 1
       ) partner ON r.type = 'direct'
       WHERE m.id = $1`,
      [id]
    );
    if (botMsg.rows.length === 0) {
      return res.status(404).json({ error: 'メッセージが見つかりません' });
    }

    const bot = botMsg.rows[0];

    // 直前のユーザーメッセージ（同一ルーム、Bot以外、Bot応答より前）
    const userMsg = await pool.query<QuestionRow>(
      `SELECT m.*, u.display_name AS sender_display_name
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.room_id = $1
         AND m.created_at < $2
         AND m.sender_id NOT IN (SELECT id FROM users WHERE is_bot = true)
         AND m.is_deleted = false
       ORDER BY m.created_at DESC
       LIMIT 1`,
      [bot.room_id, bot.created_at]
    );

    const question = userMsg.rows[0] || null;

    // 音声メッセージの場合、文字起こしテキストを付加
    if (question && question.type === 'voice') {
      const trans = await pool.query<TranscriptionRow>(
        'SELECT formatted_text, raw_text FROM voice_transcriptions WHERE message_id = $1 ORDER BY version DESC LIMIT 1',
        [question.id]
      );
      if (trans.rows.length > 0) {
        question.content = trans.rows[0].formatted_text || trans.rows[0].raw_text || question.content;
      }
    }

    res.json({
      response: bot,
      question,
    });
  } catch (err) {
    logger.error('Admin agent-log context error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
