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
 * 繋いできた相手が同じ機械 (127.0.0.0/8・::1・IPv4 写しの ::ffff:127.x) か。
 * ★ 見るのは TCP の相手 (req.socket.remoteAddress) だけ。X-Forwarded-For などの見出しは送り手が好きに書けるので見ない
 */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const v4 = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return addr === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * ★ 鍵が設定されているなら、署名の無い・合わない便は受け取らない (2026-10-01)。
 *   以前は「署名が付いているときだけ」検査していたので、署名を付けなければ素通りだった。
 * ★ 鍵が無い設定は、同じ機械 (127.0.0.1 / ::1) からの便だけ受け取る (#701、2026-12-30)。それ以外は 403。起動時に警告を出す
 *   以前は鍵が無いと誰からでも受け取り、同じ網の誰でも送り主の ID を管理者にした便でその人として AI を動かせた。
 *   同じ機械で本体と agent-server を動かす既存の設定は止めない。別の機械・別のコンテナから送るなら鍵を入れる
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
    if (!secret && !isLoopbackAddress(req.socket.remoteAddress)) {
      logger.warn(`Webhook refused: WEBHOOK_SECRET が未設定なので同じ機械からの便だけ受け取ります (from=${req.socket.remoteAddress ?? '-'})`);
      return res.status(403).json({ error: 'WEBHOOK_SECRET is not set; only loopback requests are accepted' });
    }
    // ★ 鍵が無いとき、ブラウザからの便 (Origin 見出しつき) は同じ機械でも断る。
    //   本体の webhook の送り (server/src/services/webhook.mts) は Origin を付けない。
    //   同じ機械のブラウザで開いた悪いページからの POST を「同じ機械」として通さないため (全体監査の確かめ、cors() は全 origin を許す)
    if (!secret && req.headers.origin) {
      logger.warn('Webhook refused: WEBHOOK_SECRET が未設定で、ブラウザからの便 (Origin つき) です');
      return res.status(403).json({ error: 'WEBHOOK_SECRET is not set; browser requests are refused' });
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
  logger.warn('WEBHOOK_SECRET が未設定です。webhook の署名を検査せず、同じ機械 (127.0.0.1 / ::1) からの便だけ受け取ります (docs/setup-ai-agent.md)');
}

export const router = createWebhookRouter({ secret: config.WEBHOOK_SECRET, handle: handleWebhook });
