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
 *      ★ 12-20 小野さん「A」: 本人のログインの鍵 (user_token) を添えた頼みは、本体の /api/auth/me でその鍵の持ち主が
 *      user_id と同じ (機械・ゲストでない) と確かめてから、その本人の分だけ出す (対話の CLI、docs/18 §5.4)
 *   4.5 local_run: true のときだけ「手元の AI の印」つき (対話の CLI は手元の AI でしか答えない。本番の /lh と同じ)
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

/** 本人のログインの鍵の持ち主 (本体の /api/auth/me)。鍵が使えなければ null */
export type VerifyUser = (userToken: string) => Promise<{ id: string; role?: string; is_bot?: boolean; must_change_password?: boolean } | null>;
const MAX_USER_TOKEN = 4_096;

export function createLhRequesterKeyRoute({ secret, allowedUserIds, issue, scopedBase, verifyUser }: {
  secret: () => string;
  allowedUserIds: () => string[];
  issue: (requesterId: string, opts: { dryRun: boolean; localRun: boolean }) => string;
  scopedBase: () => string;
  verifyUser: VerifyUser;
}): express.Router {
  const router = express.Router();
  router.post('/requester-key', async (req: Request, res: Response) => {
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
    const body = (req.body ?? {}) as { user_id?: unknown; user_token?: unknown; local_run?: unknown };
    const userId = body.user_id;
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) {
      res.status(400).json({ error: 'user_id (利用者の ID) が要ります' });
      return;
    }
    if (body.user_token !== undefined && (typeof body.user_token !== 'string' || !body.user_token || body.user_token.length > MAX_USER_TOKEN)) {
      res.status(400).json({ error: 'user_token の形が違います' });
      return;
    }
    let how: string;
    if (allowedUserIds().map((s) => s.toLowerCase()).includes(userId.toLowerCase())) {
      how = '試験の口座';
    } else if (typeof body.user_token === 'string') {
      // ★ 12-20 小野さん「A」: 本人のログインの鍵の持ち主が user_id と同じときだけ (ほかの人の分は出さない)
      let who: Awaited<ReturnType<VerifyUser>> = null;
      try { who = await verifyUser(body.user_token); } catch (err) {
        // ★ 監査 3 周目 任意: 届かないときは「本人が違う」と分ける (502)。出さない側に倒すのは同じ
        logger.warn(`[LH] 鍵の口: 本人の確かめで本体に届きません (user=${userId}): ${err instanceof Error ? err.message : String(err)}`);
        res.status(502).json({ error: '本人の確かめで本体に届きません' });
        return;
      }
      // ★ 機械・ゲスト・パスワードの変更待ち (コマンドのログインと同じ、docs/11 §5.6) には出さない
      if (!who || who.id.toLowerCase() !== userId.toLowerCase() || who.is_bot === true || who.role === 'guest' || who.must_change_password === true) {
        logger.warn(`[LH] 鍵の口: 本人の鍵で確かめられないので断りました (user=${userId})`);
        res.status(403).json({ error: '本人のログインで確かめられません' });
        return;
      }
      how = '本人のログインで確かめた';
    } else {
      logger.warn(`[LH] 鍵の口: 試験の口座の一覧に無い人なので断りました (user=${userId})`);
      res.status(403).json({ error: '試験の口座にだけ鍵を出します' });
      return;
    }
    const localRun = body.local_run === true;
    // ★ 出すのはいつも「書かない鍵」(試験で本物の部屋に書かない、docs/18 §4.7)。部屋に出すのは /post の出口 (botApi) だけ
    const token = issue(userId, { dryRun: true, localRun });
    logger.info(`[LH] 鍵の口: 頼んだ人の書かない鍵を 1 本出しました (user=${userId}・${how}${localRun ? '・手元の AI' : ''}・${TTL_SEC / 60} 分)`);
    res.json({ url: `${scopedBase()}/${token}`, expires_in_sec: TTL_SEC });
  });
  return router;
}
