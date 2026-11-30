import { logger } from '../../utils/logger.mts';
import * as E from '../../constants/errors.mts';
import express from 'express';
import { pool } from '../../db/pool.mts';
import { E_WEB_URL, isWebUrl } from '../../utils/webUrl.mts';
import { rejectBadUuidParam } from '../../utils/uuid.mts';


export const router = express.Router();
router.param('id', rejectBadUuidParam);   // ★ リファクタリングループ 18: 形の崩れた ID は DB に渡さず 400

/**
 * GET /api/admin/portal-links
 */
router.get('/portal-links', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM portal_links ORDER BY sort_order, created_at');
    res.json({ links: result.rows });
  } catch (err) {
    logger.error('Admin list portal links error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/admin/portal-links
 */
router.post('/portal-links', async (req, res) => {
  const { title, url, icon, pass } = req.body;
  if (!title || !url) {
    return res.status(400).json({ error: 'タイトルとURLは必須です' });
  }
  if (!isWebUrl(url)) return res.status(400).json({ error: E_WEB_URL });
  // #607 開くときに Tealus の通行証を添える (docs/11 §5.4)。付けなければ false
  if (pass !== undefined && typeof pass !== 'boolean') {
    return res.status(400).json({ error: 'pass は true / false で指定してください' });
  }
  try {
    const maxOrder = await pool.query<{ next: number }>('SELECT COALESCE(MAX(sort_order), 0) + 1 as next FROM portal_links');
    const result = await pool.query(
      `INSERT INTO portal_links (title, url, icon, sort_order, created_by, pass)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [title, url, icon || null, maxOrder.rows[0].next, req.user!.id, pass === true]
    );
    res.status(201).json({ link: result.rows[0] });
  } catch (err) {
    logger.error('Admin create portal link error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * PUT /api/admin/portal-links/:id
 */
router.put('/portal-links/:id', async (req, res) => {
  const { id } = req.params;
  const { title, url, icon, sort_order, is_active, pass } = req.body;
  if (url !== undefined && !isWebUrl(url)) return res.status(400).json({ error: E_WEB_URL });
  // #607 開くときに Tealus の通行証を添える (docs/11 §5.4)
  if (pass !== undefined && typeof pass !== 'boolean') {
    return res.status(400).json({ error: 'pass は true / false で指定してください' });
  }
  try {
    const updates: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;
    if (title !== undefined) { updates.push(`title = $${paramIndex++}`); values.push(title); }
    if (url !== undefined) { updates.push(`url = $${paramIndex++}`); values.push(url); }
    if (icon !== undefined) { updates.push(`icon = $${paramIndex++}`); values.push(icon); }
    if (sort_order !== undefined) { updates.push(`sort_order = $${paramIndex++}`); values.push(sort_order); }
    if (is_active !== undefined) { updates.push(`is_active = $${paramIndex++}`); values.push(is_active); }
    if (pass !== undefined) { updates.push(`pass = $${paramIndex++}`); values.push(pass); }
    if (updates.length === 0) return res.status(400).json({ error: '更新する項目がありません' });
    values.push(id);
    const result = await pool.query(
      `UPDATE portal_links SET ${updates.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'リンクが見つかりません' });
    res.json({ link: result.rows[0] });
  } catch (err) {
    logger.error('Admin update portal link error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * DELETE /api/admin/portal-links/:id
 */
router.delete('/portal-links/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM portal_links WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'リンクが見つかりません' });
    res.json({ success: true });
  } catch (err) {
    logger.error('Admin delete portal link error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
