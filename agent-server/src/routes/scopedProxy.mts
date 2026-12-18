/**
 * #564 中継 /tealus-scoped/<鍵>/… → 本体 (TEALUS_API_URL)/… に X-Tealus-Requester: <依頼した人> を付けて流す。
 *
 * ★ AI の道具 (tealus-mcp) の接続先を依頼ごとにここへ向ける (lightV2.mts の buildLightV2McpConfig)。
 *   tealus-mcp 自身は変えない (本体の URL の代わりにこの URL を受け取るだけ)。
 * ★ 呼び出し側が付けた X-Tealus-Requester は捨て、鍵の人に置き換える。資格 (Authorization) は足さない
 *   = この中継を知っていても、本体へ直接呼ぶより広くは何もできない
 * ★ 本文はそのまま流す (express.json より前に置く。添付の送信も通す)
 */
import express from 'express';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { scopedTokenInfo } from '../lib/requesterContext.mts';
import { logger } from '../lib/logger.mts';
import { errorText } from '../lib/logFormat.mts';
import { randomUUID } from 'node:crypto';
import { dryRunReply } from '../lh/dryRunReply.mts';

// ★ 12-18 x-tealus-local-run も捨てる (呼び出し側が手元の AI のふりをして「外に出さない」部屋を読めないように。付けるのは鍵から)
const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'x-tealus-requester', 'x-tealus-local-run', 'keep-alive', 'upgrade']);

/** 書かない鍵の本文を読む。JSON で 1 MB までのときだけ解く。それ以外 (添付・大きい・壊れた) は読み捨てて undefined */
async function readJsonBody(req: Request): Promise<unknown> {
  const isJson = /application\/json/i.test(String(req.headers['content-type'] ?? ''));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (isJson && size <= 1_000_000) chunks.push(c as Buffer);
  }
  if (!isJson || size > 1_000_000) return undefined;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return undefined; }
}

/** 道 (query を除く) が /api/ で始まり、. や .. の段・符号化した / . \・逆斜線・空の段を含まないか */
export function isPlainApiPath(url: string): boolean {
  const p = url.split('?')[0];
  if (!p.startsWith('/api/')) return false;
  if (/%2f|%2e|%5c|\\/i.test(p)) return false;
  return p.slice(1).split('/').every((seg, i, all) => seg !== '.' && seg !== '..' && (seg !== '' || i === all.length - 1));
}

/** 本体へ流す頭 (hop-by-hop を外し、頼んだ人の印を付ける) */
function forwardHeaders(req: Request, requesterId: string, localRun = false): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP.has(k.toLowerCase())) continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  headers.set('x-tealus-requester', requesterId);
  if (localRun) headers.set('x-tealus-local-run', '1');   // ★ 12-18 LH 手元の AI の便だけ (docs/18 §4.9)
  return headers;
}

export function createScopedProxy({ upstream }: { upstream: () => string }): express.Router {
  const router = express.Router();
  router.use('/:token', async (req: Request, res: Response) => {
    // ★ 道具は agent-server と同じマシンで動く。外からは受けない (本体の /agent-api 中継経由でも届かせない)
    const from = req.socket.remoteAddress || '';
    // ★★ 本体の /agent-api も localhost から届くので、それだけでは足りない。Cloudflare / nginx が付ける印があれば外から来たもの
    //   (本体側も /agent-api/tealus-scoped を断っている。2 重の守り)
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from) || req.headers['x-forwarded-for'] || req.headers['cf-ray']) {
      res.status(403).json({ error: '中継は agent-server と同じマシンからだけ受けます' });
      return;
    }
    const info = scopedTokenInfo(String(req.params.token));
    const requesterId = info?.requesterId;
    if (!info || !requesterId) {
      res.status(403).json({ error: '中継の鍵が無効です (期限切れ)' });
      return;
    }
    // ★ リファクタリングループ 45 (12-01): 流すのは本体の /api/ の道だけ。本体の印の一覧 (requesterAllowlist) は /api にしか無く、
    //   ほかの道 (/mcp・/agent-api・/media・/rtc) へ流すと印による絞りの外に出られた。崩れた道 (..・符号化した / や .・逆斜線・//) も断る
    if (!isPlainApiPath(req.url)) {
      res.status(403).json({ error: '中継は本体の /api/ の道だけ流します' });
      return;
    }
    // ★ LH 段階 0 (docs/18 §4.7): 「書かない鍵」は読む要求と道具のログインだけ流す。書く要求は流さずに記録し、書いたことにして返す
    // ★ 12-15 小野さん「A」: 返事は本番の成功と同じ形 (lh/dryRunReply.mts)。「試験」とは返さない (AI が気づいて答えが変わる)。止めたことは記録にだけ
    if (info.dryRun && !['GET', 'HEAD'].includes(req.method) && !(req.method === 'POST' && req.url.split('?')[0] === '/api/auth/login')) {
      const path = req.url.split('?')[0];
      const body = await readJsonBody(req);   // 流さない。JSON なら返事の形を作るのに使う (添付は読み捨てる)
      // ★ 12-16 (#692): 文字起こしの道具は、今ある文字起こしを読むだけの口で読む (無ければ下の「まだ処理中」。新しく文字起こしは始めない)
      const tm = req.method === 'POST' ? path.match(/^\/api\/bot\/messages\/([^/]+)\/transcribe$/) : null;
      const force = (body as { force_retranscribe?: unknown } | null)?.force_retranscribe === true;
      if (tm && !force) {
        try {
          const r = await fetch(`${upstream()}/api/bot/messages/${tm[1]}/transcription`, { method: 'GET', headers: forwardHeaders(req, requesterId, info.localRun) });
          const j = await r.json().catch(() => ({})) as { status?: string; message_type?: string };
          logger.info(`[LH] 書かない中継: ${path} は読むだけの口で読んだ (${r.status} ${j.status ?? ''}、user=${requesterId})`);
          if (!r.ok || j.status === 'done') { res.status(r.status).json(j); return; }
          const p = dryRunReply({ method: req.method, path, body, now: new Date(), newId: randomUUID });
          res.status(p.status).json({ ...(p.body as object), ...(j.message_type ? { message_type: j.message_type } : {}) });
          return;
        } catch (err) {
          logger.warn(`[LH] 文字起こしを読めませんでした (まだ処理中として返す): ${errorText(err)}`);
        }
      }
      logger.info(`[LH] 書かない中継: ${req.method} ${path} を本体へ流さず記録だけ (user=${requesterId})`);
      const r = dryRunReply({ method: req.method, path, body, now: new Date(), newId: randomUUID });
      res.status(r.status).json(r.body);
      return;
    }
    const headers = forwardHeaders(req, requesterId, info.localRun);
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    try {
      const r = await fetch(`${upstream()}${req.url}`, {
        method: req.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: 'half' } : {}),
      } as RequestInit);
      res.status(r.status);
      r.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) res.setHeader(k, v); });
      res.send(Buffer.from(await r.arrayBuffer()));
    } catch (err) {
      logger.warn(`[scoped-proxy] 本体へ流せませんでした: ${errorText(err)}`);
      if (!res.headersSent) res.status(502).json({ error: '本体へ届きませんでした' });
    }
  });
  return router;
}
