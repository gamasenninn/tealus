import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import express from 'express';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { isUuid, badIdMessage } from '../utils/uuid.mts';
import { parseLimit, parseOffset } from '../utils/queryLimit.mts';
import { escapeLike } from '../services/searchSnippet.mts';
import { latestTranscriptionLateral } from '../services/transcriptionLatest.mts';

export const router = express.Router();

router.use(authenticate);

/** 検索クエリパラメータ (境界キャスト用) */
interface SearchQuery {
  q?: string;
  room_id?: string;
  tag_id?: string;
  tag_names?: string;
  is_done?: string;
  sort?: string;
  limit?: string;
  offset?: string;
}

/** 検索結果 1 行 (タグフィルタ時のみ is_done/priority/tag_* が付く) */
interface SearchResultRow {
  id: string;
  dm_partner_name?: string | null;   // ★ 改善ループ 165: 個別トークの相手
  room_id: string;
  sender_id: string;
  content: string | null;
  type: string;
  created_at: Date;
  is_deleted: boolean;
  sender_display_name: string;
  sender_avatar_url: string | null;
  room_name: string;
  room_type: string;
  transcription_text: string | null;
  transcription_raw: string | null;
  is_done?: boolean;
  priority?: number;
  tag_id?: string;
  tag_name?: string;
}

/**
 * GET /api/search?q=keyword&room_id=optional&limit=50
 * Search messages across all rooms (or within a specific room)
 * Searches both message content and voice transcriptions
 */
router.get('/', async (req, res) => {
  const { room_id, tag_id, tag_names, is_done, sort, limit = '50', offset = '0' } = req.query as SearchQuery;
  // ★ リファクタリングループ 17 の見直し: ?q=a&q=b (配列) だと q.trim() が try の外で投げていた。文字でなければ無いものとして扱う
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const userId = req.user!.id;
  const tagNameList = tag_names ? tag_names.split(',').map(s => s.trim()).filter(Boolean) : [];
  // ★ #543 ID の形を確かめる (壊れた ID は DB の変換で落ちて 500 になっていた)
  for (const v of [room_id, tag_id]) if (v && !isUuid(v)) return res.status(400).json({ error: badIdMessage(String(v)) });

  // tag_id/tag_names 指定時はキーワード不要
  if (!q && !tag_id && tagNameList.length === 0) {
    return res.status(400).json({ error: '検索キーワードまたはタグは必須です' });
  }

  const parsedLimit = parseLimit(limit, 50, 100);
  const parsedOffset = parseOffset(offset);   // ★ 改善ループ 146: 上限つきの 1 か所へ
  // ★ リファクタリングループ 17: % と _ は文字として探す (bot の検索と同じ escapeLike。以前は「10%」が「10時」にも当たった)
  const keyword = q ? `%${escapeLike(q.trim())}%` : null;

  try {
    // 動的クエリ構築
    let paramIdx = 1;
    const params: unknown[] = [];
    const joins: string[] = [];
    const wheres = ['m.is_deleted = false'];

    // ユーザーのルームアクセス制限
    params.push(userId);
    joins.push(`JOIN room_members rm ON rm.room_id = m.room_id AND rm.user_id = $${paramIdx++}`);

    // ルーム指定
    if (room_id) {
      params.push(room_id);
      wheres.push(`m.room_id = $${paramIdx++}`);
    }

    // タグフィルタ
    const hasTagFilter = !!(tag_id || tagNameList.length > 0);

    if (tag_id) {
      // 単一タグ: tag_id ベース（ルーム内検索）
      params.push(tag_id);
      joins.push(`INNER JOIN message_tags mt ON mt.message_id = m.id AND mt.tag_id = $${paramIdx++}`);
      joins.push(`INNER JOIN tags t_filter ON t_filter.id = mt.tag_id`);
    } else if (tagNameList.length > 0) {
      // tag_names ベース: サブクエリで AND 検索
      const placeholders = tagNameList.map(name => {
        params.push(name);
        return `$${paramIdx++}`;
      });
      params.push(tagNameList.length);
      wheres.push(`m.id IN (
        SELECT mt_sub.message_id FROM message_tags mt_sub
        JOIN tags t_sub ON t_sub.id = mt_sub.tag_id
        WHERE t_sub.name IN (${placeholders.join(',')})
        GROUP BY mt_sub.message_id
        HAVING COUNT(DISTINCT t_sub.name) = $${paramIdx++}
      )`);
      // 最初の TODO タグの is_done/priority を取得するために JOIN
      params.push(tagNameList[0]);
      joins.push(`INNER JOIN message_tags mt ON mt.message_id = m.id`);
      joins.push(`INNER JOIN tags t_filter ON t_filter.id = mt.tag_id AND t_filter.name = $${paramIdx++}`);
    }

    if (hasTagFilter) {
      // 完了状態フィルタ
      if (is_done !== undefined && is_done !== '') {
        params.push(is_done === 'true');
        wheres.push(`mt.is_done = $${paramIdx++}`);
      }
    }

    // キーワード検索
    if (keyword) {
      params.push(keyword);
      const kwIdx = paramIdx++;
      // ★ 先に候補を索引 (trgm) で絞る (改善ループ 13 回目)。OR が LATERAL をまたぐと索引が使われず、
      //   0 件でも毎回 3.4 万便を全部読んでいた (本番 300ms)。候補は文字起こしのどの版で当たってもよく、
      //   下の条件 (最新の版で当たるか) は今までどおりなので、結果は変わらない
      // ★ 改善ループ 165: スタンプ (本文はスタンプの ID) とフォーム (本文は JSON) は語で当てない。
      //   「12」「cafe」が UUID に、「label」が全フォームに当たり、結果に ID や JSON が並んでいた
      wheres.push(`m.id IN (
        SELECT id FROM messages WHERE content ILIKE $${kwIdx} AND type NOT IN ('stamp', 'form')
        UNION
        SELECT message_id FROM voice_transcriptions WHERE formatted_text ILIKE $${kwIdx} OR raw_text ILIKE $${kwIdx}
      )`);
      wheres.push(`(
        (m.content ILIKE $${kwIdx} AND m.type NOT IN ('stamp', 'form'))
        OR (m.type = 'voice' AND (vt.formatted_text ILIKE $${kwIdx} OR vt.raw_text ILIKE $${kwIdx}))
      )`);
    }

    // ソート
    // ★ 改善ループ 165: 同じ時刻の投稿 (まとめ入れ) がページの境目で重なる・抜けないよう id でも並べる (部屋の履歴の #664 と同じ)
    let orderBy = 'm.created_at DESC, m.id DESC';
    if (sort === 'priority' && hasTagFilter) {
      orderBy = 'mt.priority DESC, m.created_at DESC, m.id DESC';
    }

    params.push(parsedLimit, parsedOffset);


    const query = `
      SELECT m.id, m.room_id, m.sender_id, m.content, m.type, m.created_at, m.is_deleted,
             u.display_name AS sender_display_name, u.avatar_url AS sender_avatar_url,
             r.name AS room_name, r.type AS room_type,
             vt.formatted_text AS transcription_text, vt.raw_text AS transcription_raw,
             CASE WHEN r.type = 'direct' THEN (SELECT u2.display_name FROM room_members rm2 JOIN users u2 ON u2.id = rm2.user_id WHERE rm2.room_id = m.room_id AND rm2.user_id <> $1 ORDER BY u2.display_name LIMIT 1) END AS dm_partner_name
             ${hasTagFilter ? ', mt.is_done, mt.priority, t_filter.id AS tag_id, t_filter.name AS tag_name' : ''}
      FROM messages m
      JOIN users u ON u.id = m.sender_id
      JOIN rooms r ON r.id = m.room_id
      ${joins.join('\n      ')}
      ${latestTranscriptionLateral('m')}
      WHERE ${wheres.join(' AND ')}
      ORDER BY ${orderBy}
      LIMIT $${paramIdx++} OFFSET $${paramIdx++}
    `;

    const result = await pool.query<SearchResultRow>(query, params);
    // ★ 改善ループ 165: 検索語は書かない (bot の検索と同じく字数だけ)
    logger.debug(`search: q=${q ? `<${String(q).length} 字>` : ''} room=${room_id || 'all'} tags=${tag_names || tag_id || ''} results=${result.rows.length}`);

    // For voice messages, use transcription as display content
    const results = result.rows.map(r => {
      if (r.type === 'voice' && !r.content) {
        r.content = r.transcription_text || r.transcription_raw || null;
      }
      // Get room display name for direct rooms
      // ★ 改善ループ 165: 個別トークは相手の名前 (以前は送った人の名前で、自分の投稿だと部屋名が自分になった)
      if (r.room_type === 'direct') {
        r.room_name = r.dm_partner_name || r.sender_display_name;
      }
      return r;
    });

    res.json({ results });
  } catch (err) {
    logger.error('Search error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
