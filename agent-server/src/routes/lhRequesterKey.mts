/**
 * LH 段階 0 — CLI (tealus-lh) に「頼んだ人の鍵」を 1 本出す口 (docs/18 §8 の 10、2026-12-15 小野さん決まり)。
 *
 * ★ CLI は別のプロセスなので、頼んだ人に絞る鍵 (lib/requesterContext.mts) を自分では作れない。
 *   ここで 1 本もらい、今の中継 (/tealus-scoped/<鍵>、routes/scopedProxy.mts) をそのまま使う。
 * ★ 守り:
 *   1. 合言葉 (LH_CLI_SECRET) が 16 字以上で設定されていなければ口ごと無い (404) — 本番に入れても、設定するまで何も開かない
 *   2. このマシンの中からだけ。Cloudflare / nginx の印 (x-forwarded-for・cf-ray) があれば外から来たもの (今の中継と同じ)
 *   3. 合言葉は x-lh-secret で受け、長さの違いで時間が変わらない比べ方をする
 *   4. 出すのは試験の口座の一覧 (LH_TEST_USER_IDS) の人だけ。本番の口座に鍵を出す口にしない (docs/18 §9 の 9)
 *   5. 本体側も /agent-api/lh を断る (server/src/app.mts) — 2 重
 * ★ 鍵は 15 分で切れる (requesterContext の既定)。CLI は便ごとに取り直す (eval は 15 分を超える)
 * ★ 出したことは記録に残す (誰の鍵か。鍵そのものは書かない)
 * ★ 出す鍵はいつも「書かない鍵」: 中継は読む要求と道具のログインだけ本体へ流す (lib/requesterContext.mts の dryRun)
 */
import express from 'express';
import type { Request, Response } from 'express';
import crypto from 'node:crypto';
import { logger } from '../lib/logger.mts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN_SECRET = 16;
const TTL_SEC = 15 * 60;

function sameSecret(given: string, expected: string): boolean {
  // ★ 長さが違うと timingSafeEqual が投げるので、両方を同じ長さの要約にしてから比べる
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createLhRequesterKeyRoute({ secret, allowedUserIds, issue, scopedBase }: {
  secret: () => string;
  allowedUserIds: () => string[];
  issue: (requesterId: string, opts: { dryRun: boolean }) => string;
  scopedBase: () => string;
}): express.Router {
  const router = express.Router();
  router.post('/requester-key', (req: Request, res: Response) => {
    const expected = secret() || '';
    if (expected.length < MIN_SECRET) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const from = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from) || req.headers['x-forwarded-for'] || req.headers['cf-ray']) {
      logger.warn(`[LH] 鍵の口: 外からの要求を断りました (from=${from})`);
      res.status(403).json({ error: 'この口は agent-server と同じマシンからだけ受けます' });
      return;
    }
    const given = req.headers['x-lh-secret'];
    if (typeof given !== 'string' || !sameSecret(given, expected)) {
      logger.warn('[LH] 鍵の口: 合言葉が違うので断りました');
      res.status(403).json({ error: '合言葉が違います' });
      return;
    }
    const userId = (req.body as { user_id?: unknown } | undefined)?.user_id;
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) {
      res.status(400).json({ error: 'user_id (利用者の ID) が要ります' });
      return;
    }
    if (!allowedUserIds().map((s) => s.toLowerCase()).includes(userId.toLowerCase())) {
      logger.warn(`[LH] 鍵の口: 試験の口座の一覧に無い人なので断りました (user=${userId})`);
      res.status(403).json({ error: '試験の口座にだけ鍵を出します' });
      return;
    }
    // ★ 出すのはいつも「書かない鍵」(試験で本物の部屋に書かない、docs/18 §4.7)。本物に書く鍵を出す形 (chat) は決めてから
    const token = issue(userId, { dryRun: true });
    logger.info(`[LH] 鍵の口: 頼んだ人の書かない鍵を 1 本出しました (user=${userId}・${TTL_SEC / 60} 分)`);
    res.json({ url: `${scopedBase()}/${token}`, expires_in_sec: TTL_SEC });
  });
  return router;
}
