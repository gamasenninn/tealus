/**
 * Agent control API — Deep agent の cancel、cc-projects 一覧 など
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { logger } from '../lib/logger.mts';
import * as deepRegistry from '../agents/deepRegistry.mts';
import * as lightRegistry from '../agents/lightRegistry.mts';
import * as botApi from '../lib/botApi.mts';
import { getBotIdentity } from '../webhook/handler.mts';
import { errorText } from '../lib/logFormat.mts';

export const router = express.Router();

/**
 * #338 Phase 1: GET /agent/identity — アプリ内アシスタントの identity を返す。
 * クライアントの「エージェントに送る」compose ヘルパーが、正しい宛先メンション
 * (@<display_name>) を組み立て、他の bot (LINE 等) と区別するのに使う。
 */
router.get('/identity', (req, res) => {
  res.json(getBotIdentity());
});

// ★ GET /agent/cc-projects (画面の @ の候補、#253) は本体が答える (server/src/routes/ccQueue.mts)。ここにあった古い側は 2026-12-02 に消した

/**
 * 実行中の agent を中断する。
 *
 * Deep (#250) と Light (通常応答) の両方を見る。同一 room で両方が同時に走ることは無いので、
 * Deep → Light の順に試し、当たった方の文言を出す。
 * ★ 12-30 LH (札の部屋・/lh・差し替え口 lh) も lightRegistry に止める合図つきで登録する (docs/18 §4.7)。文言は Light と同じ
 */
router.post('/cancel', async (req, res) => {
  const { room_id } = (req.body || {}) as { room_id?: string };
  if (!room_id) {
    return res.status(400).json({ error: 'room_id is required' });
  }
  let tier: 'deep' | 'light' | null = null;
  let result = deepRegistry.cancel(room_id);
  if (result.was_running) {
    tier = 'deep';
  } else {
    result = lightRegistry.cancel(room_id);
    if (result.was_running) tier = 'light';
  }
  if (tier) {
    await botApi.pushStatus(room_id, 'idle').catch(() => {});
    const notice = tier === 'deep' ? '⏹ 分析を中断しました。' : '⏹ 応答を中断しました。';
    await botApi.pushMessage(room_id, notice).catch(() => {});
  }
  logger.info(`[Cancel] room=${room_id} was_running=${result.was_running} tier=${tier || '-'}`);
  res.json({ ...result, tier });
});
