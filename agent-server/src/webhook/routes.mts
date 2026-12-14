/**
 * Webhook受信エンドポイント
 */
import express from 'express';
import type { Request, Response } from 'express';
import crypto from 'node:crypto';
import * as config from '../config.mts';
import { logger } from '../lib/logger.mts';
import { handleWebhook } from './handler.mts';
import type { WebhookPayload } from '../types.mts';
import { errorText } from '../lib/logFormat.mts';

interface WebhookRouterOptions {
  secret: string;
  handle: (body: WebhookPayload) => Promise<void>;
}

/**
 * express.json の verify に渡す: 届いた生の本文を req.rawBody に残す (構造の見直し 15、2026-12-14)
 * ★ 署名は送り手が送った文字列に付いている。組み直した JSON (JSON.stringify(req.body)) で確かめると、
 *   空白・\u 表記・数の書き方 (1.0 → 1) が違うだけで正しい便を 401 にし、逆に生の本文と違うものが通る余地を残す
 */
export function keepRawBody(req: unknown, _res: unknown, buf: Buffer): void {
  (req as { rawBody?: Buffer }).rawBody = buf;
}

/** 署名が鍵で作られたものか。長さが違う・形が崩れているものは false (timingSafeEqual が投げないように先に弾く) */
function signatureMatches(secret: string, signed: Buffer | string, signature: unknown): boolean {
  if (typeof signature !== 'string') return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(signed).digest('hex')}`);
  const given = Buffer.from(signature);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * ★ 鍵が設定されているなら、署名の無い・合わない便は受け取らない (2026-10-01)。
 *   以前は「署名が付いているときだけ」検査していたので、署名を付けなければ素通りだった。
 * ★ 鍵が無い設定は以前どおり受け取る (採用者の既存の設定を黙って止めない)。起動時に警告を出す
 */
export function createWebhookRouter({ secret, handle }: WebhookRouterOptions) {
  const router = express.Router();

  /**
   * POST /webhook/tealus
   * Tealus Serverからの Webhook受信
   */
  router.post('/tealus', (req: Request, res: Response) => {
    // ★ 生の本文があればそれで確かめる。無い (keepRawBody を付けずに組んだ) ときだけ以前の組み直しに戻る
    const raw = (req as Request & { rawBody?: Buffer }).rawBody;
    if (secret && !signatureMatches(secret, raw ?? JSON.stringify(req.body), req.headers['x-tealus-signature'])) {
      logger.warn('Webhook signature missing or mismatch');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    // 即応答（処理はバックグラウンド）
    res.json({ ok: true });

    // バックグラウンドで処理
    handle(req.body as WebhookPayload).catch(err => {
      logger.error(`Webhook handler error: ${errorText(err)}`);
    });
  });

  return router;
}

if (!config.WEBHOOK_SECRET) {
  logger.warn('WEBHOOK_SECRET が未設定です。webhook の署名を検査していません (docs/setup-ai-agent.md)');
}

export const router = createWebhookRouter({ secret: config.WEBHOOK_SECRET, handle: handleWebhook });
