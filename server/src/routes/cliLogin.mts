/**
 * コマンドのログイン (docs/11 §5.6、2026-12-20 小野さん「①B」)。LH の対話の CLI (docs/18 §5.4) が使う。
 *
 * - POST /api/sso/cli-login  本文 { port, state, challenge } (ログインの鍵が必須。画面で本人が押したときだけ呼ばれる)
 *     → { url: http://127.0.0.1:<port>/callback?code=<合札>&state=<state> }
 * - POST /api/sso/cli-token  本文 { code, verifier } (鍵は要らない。合札と verifier が鍵)
 *     → { token, user: { id, login_id, display_name } }
 *
 * ★ 戻り先のホストは 127.0.0.1 に決め打ち (引数で受けない)。合札は 60 秒・使い切り (services/cliLogin.mts)
 * ★ CLI_LOGIN=1 のときだけ開く (採用者の本体に黙って新しいログインの道を開けない)
 * ★ 合札・verifier・鍵は記録に書かない (誰に・断った理由だけ)
 * ★ /api/sso の他の口 (routes/sso.mts) は全部ログインが要るので、cli-token のために別の router にした
 */
import express from 'express';
import { authenticate, generateTokenKeepingAuthAt, authAtOf } from '../middleware/auth.mts';
import type { AuthUser } from '../types.mts';
import { appPassRefusal } from '../services/appPassEligibility.mts';
import {
  issueCliCode, takeCliCode, isCliPort,
  CLI_STATE_RE, CLI_CHALLENGE_RE, CLI_VERIFIER_RE, CLI_CODE_RE,
} from '../services/cliLogin.mts';
import { SELF_USER_COLUMNS } from '../utils/selfUserColumns.mts';
import { pool } from '../db/pool.mts';
import { logger } from '../utils/logger.mts';

export const router = express.Router();

const UNAVAILABLE = 'コマンドのログインは使えません';
const BAD_CODE = 'ログインをやり直してください';

const enabled = () => process.env.CLI_LOGIN === '1';

router.post('/cli-login', (req, res, next) => {
  if (!enabled()) return res.status(404).json({ error: UNAVAILABLE });
  next();
}, authenticate, async (req, res) => {
  const { port, state, challenge } = (req.body ?? {}) as { port?: unknown; state?: unknown; challenge?: unknown };
  if (!isCliPort(port)) return res.status(400).json({ error: 'port は 1024〜65535 の整数で指定してください' });
  if (typeof state !== 'string' || !CLI_STATE_RE.test(state)) return res.status(400).json({ error: 'state は 32 桁の 16 進 (小文字) で指定してください' });
  if (typeof challenge !== 'string' || !CLI_CHALLENGE_RE.test(challenge)) return res.status(400).json({ error: 'challenge は 43 字の base64url で指定してください' });
  const user = req.user!;
  const notFor = await appPassRefusal(user) ?? (user.must_change_password ? 'パスワードの変更待ち' : null);
  if (notFor) {
    logger.info(`[cli-login] 出さない: user=${user.id} — ${notFor}`);
    return res.status(404).json({ error: UNAVAILABLE });
  }
  // ★ 押した人の鍵の「最初のログイン」を引き継ぐ (authenticate が確かめた鍵。監査 1 周目の直すべき 2)
  const authAt = authAtOf(String(req.headers.authorization ?? '').slice('Bearer '.length));
  if (authAt === null) {
    logger.info(`[cli-login] 出さない: user=${user.id} — 鍵に最初のログインの時刻が無い`);
    return res.status(404).json({ error: UNAVAILABLE });
  }
  const code = issueCliCode(user.id, challenge, authAt);
  logger.info(`[cli-login] 合札を出した: user=${user.id} port=${port}`);
  res.json({ url: `http://127.0.0.1:${port}/callback?code=${encodeURIComponent(code)}&state=${state}` });
});

router.post('/cli-token', async (req, res) => {
  if (!enabled()) return res.status(404).json({ error: UNAVAILABLE });
  const { code, verifier } = (req.body ?? {}) as { code?: unknown; verifier?: unknown };
  if (typeof code !== 'string' || !CLI_CODE_RE.test(code) || typeof verifier !== 'string' || !CLI_VERIFIER_RE.test(verifier)) {
    return res.status(400).json({ error: BAD_CODE });
  }
  const hit = takeCliCode(code, verifier);
  if (!hit) {
    logger.info('[cli-login] 替えない: 合札が無い・期限切れ・verifier が合わない');
    return res.status(400).json({ error: BAD_CODE });
  }
  let user: AuthUser | undefined;
  try {
    const r = await pool.query<AuthUser>(`SELECT ${SELF_USER_COLUMNS} FROM users WHERE id = $1 AND is_active = true`, [hit.userId]);
    user = r.rows[0];
  } catch (err) {
    logger.error(`[cli-login] 利用者を読めません: ${err instanceof Error ? err.message : String(err)}`);
    return res.status(500).json({ error: 'サーバーエラー' });
  }
  // ★ 合札を出した後に止めた・ゲストにした人には出さない
  const notFor = !user ? '止めた人・見つからない' : (await appPassRefusal(user)) ?? (user.must_change_password ? 'パスワードの変更待ち' : null);
  if (!user || notFor) {
    logger.info(`[cli-login] 替えない: user=${hit.userId} — ${notFor}`);
    return res.status(400).json({ error: BAD_CODE });
  }
  const token = generateTokenKeepingAuthAt(user, hit.authAt);
  if (!token) {
    logger.info(`[cli-login] 替えない: user=${user.id} — 最初のログインから 30 日を過ぎている`);
    return res.status(400).json({ error: BAD_CODE });
  }
  logger.info(`[cli-login] 鍵に替えた: user=${user.id}`);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token, user: { id: user.id, login_id: user.login_id, display_name: user.display_name } });
});
