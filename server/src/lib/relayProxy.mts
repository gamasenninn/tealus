/**
 * 遠くの機械の中継の口 /relay-api (2026-12-23、オブザーバー班の頼み・小野さん了承)
 *
 * 社外の PC などが HTTPS で Tealus の公開名へ送ったものを、同じ PC の中の中継役 (tealus-observer の relay) へ
 * **中身を読まずに**渡すだけ。設計は tealus-observer の docs/relay-design.md §2。
 *
 * ★ Tealus の側では認証しない。機械ごとの鍵・話題の決定・回数の上限・中身の確かめ・Origin の拒否は全部中継役がする
 * ★ express.json() より前に置く (中身を読まない = 生のまま渡す)。/api の前置き (requesterAllowlist) や requestLog も通らない
 *   (= Authorization を含む見出しを Tealus の記録に書かない)
 * ★ RELAY_URL が無ければ口は閉じている (明示の 404。画面へ落ちない)
 * ★ 通す道は 2 つだけ。/agent-api の除外と同じく、デコード・連続する / の畳み込み・小文字化をしてから比べ、
 *   中継役へは**決まった書き方の道**で渡す (書き方の揺れや問い合わせの文字を中継役へ持ち込まない)
 * ★ Cookie (Tealus のセッション) は中継役へ渡さない
 * ★ 中継役が止まっているときは errorResponsePlugin がすぐ 5xx を返す (on.error を渡すと既定が外れるので明示する。app.mts の /agent-api の説明)
 * ★ 時間の鎖: 中継役 10 秒 < Tealus 15 秒 < 送る側 20 秒 < NAS の nginx 60 秒 (relay-design.md §3.4)
 *   ★★ 中継役を待つのは proxyTimeout (15 秒、切れたら 504)。送る側とのソケットの timeout は**それより長く** (17 秒) する。
 *   同じ値だとソケットが先に切れ、504 を返さずに接続を壊す (fable 監査 40 周目。同じ設定の作りものの中継を 1.5 秒に縮めて ECONNRESET を確かめた)
 */
import type { IncomingMessage } from 'node:http';
import express from 'express';
import { createProxyMiddleware, errorResponsePlugin } from 'http-proxy-middleware';
import { relayUrl } from './upstream.mts';
import { logger } from '../utils/logger.mts';

/** 通す道 (小文字・畳み込み後) → 許す方法 */
const ALLOWED: Record<string, string> = { '/v1/publish': 'POST', '/v1/health': 'GET' };

const CANON = Symbol('relayCanonicalPath');
type WithCanon = IncomingMessage & { [CANON]?: string };

/** 試験で時間を縮めるためだけの差し替え (本番は既定のまま) */
export type RelayTimeouts = { proxyTimeoutMs: number; socketTimeoutMs: number };
export const RELAY_TIMEOUTS: RelayTimeouts = { proxyTimeoutMs: 15000, socketTimeoutMs: 17000 };

export function createRelayApi(t: RelayTimeouts = RELAY_TIMEOUTS): express.Router {
  if (!(t.socketTimeoutMs > t.proxyTimeoutMs)) throw new Error('relay: socketTimeoutMs は proxyTimeoutMs より長くする');
  const router = express.Router();

  router.use((req, res, next) => {
    if (!relayUrl()) return res.status(404).json({ error: 'Not found' });
    let p: string;
    try { p = decodeURIComponent(req.path); } catch { return res.status(400).json({ error: 'Bad request' }); }
    p = p.replace(/\/+/g, '/').toLowerCase();
    if (ALLOWED[p] !== req.method) return res.status(404).json({ error: 'Not found' });
    (req as WithCanon)[CANON] = p;
    next();
  });

  router.use(createProxyMiddleware({
    router: () => relayUrl() as string,   // 呼ぶたびに読む (上の門で無いときは閉じている)
    pathRewrite: (_path, req) => (req as WithCanon)[CANON] as string,
    changeOrigin: true,
    proxyTimeout: t.proxyTimeoutMs,
    timeout: t.socketTimeoutMs,
    plugins: [errorResponsePlugin],
    on: {
      proxyReq: (proxyReq) => { proxyReq.removeHeader('cookie'); },
      // ★ 記録は道と理由だけ (見出し・中身は書かない)
      error: (err, req) => { logger.debug(`[relay-api proxy] ${(req as WithCanon)[CANON] ?? ''}: ${err.message}`); },
    },
  }));

  return router;
}
