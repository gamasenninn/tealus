/**
 * コマンドのログイン (docs/11 §5.6、2026-12-20 小野さん「①B」)。
 * POST /api/sso/cli-login (本人が画面で押す) → 127.0.0.1 の戻り先に使い切りの合札 → POST /api/sso/cli-token で鍵に替える。
 * ★ 戻り先のホストは 127.0.0.1 に決め打ち・合札は 60 秒で 1 回だけ・verifier が合わなければ替えない・CLI_LOGIN=1 のときだけ開く
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { generateTokenKeepingAuthAt } from '../../src/middleware/auth.mts';
import { resetCliLoginCodes, CLI_CODE_TTL_MS } from '../../src/services/cliLogin.mts';
import { logger } from '../../src/utils/logger.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

const STATE = '0123456789abcdef0123456789abcdef';
const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const VERIFIER = b64url(crypto.randomBytes(32));
const CHALLENGE = b64url(crypto.createHash('sha256').update(VERIFIER).digest());

describe('コマンドのログイン /api/sso/cli-login・cli-token', () => {
  let user: TestUser;
  const saved = process.env.CLI_LOGIN;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => {
    if (saved === undefined) delete process.env.CLI_LOGIN; else process.env.CLI_LOGIN = saved;
    await closeTestDb();
  });
  beforeEach(async () => {
    await cleanTestDb();
    resetCliLoginCodes();
    process.env.CLI_LOGIN = '1';
    user = await createTestUser({ login_id: 'EMP001', display_name: '田中太郎' });
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  const start = (u: TestUser | null, body: object) => {
    const r = request(app).post('/api/sso/cli-login');
    if (u) r.set('Authorization', `Bearer ${u.token}`);
    return r.send(body);
  };
  const exchange = (body: object) => request(app).post('/api/sso/cli-token').send(body);
  const codeOf = (url: string) => new URL(url).searchParams.get('code')!;

  it('★ 127.0.0.1 の戻り先に合札を付けて返し、verifier で本人の鍵に替えられる', async () => {
    const res = await start(user, { port: 51234, state: STATE, challenge: CHALLENGE });
    expect(res.status).toBe(200);
    const u = new URL(res.body.url);
    expect(`${u.protocol}//${u.host}${u.pathname}`).toBe('http://127.0.0.1:51234/callback');
    expect(u.searchParams.get('state')).toBe(STATE);
    expect(u.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const t = await exchange({ code: u.searchParams.get('code'), verifier: VERIFIER });
    expect(t.status).toBe(200);
    expect(t.body.user).toEqual({ id: user.user.id, login_id: 'EMP001', display_name: '田中太郎' });
    // ★ ふつうのログインと同じ鍵 (本体の口がそのまま通る)
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${t.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.user.id);
    const claims = jwt.decode(t.body.token) as { id: string; exp: number; iat: number; auth_at: number };
    expect(claims.id).toBe(user.user.id);
    expect(claims.exp - claims.iat).toBe(7 * 24 * 3600);
  });

  it('★ 押した人の鍵の「最初のログイン」(auth_at) を引き継ぐ (30 日の上限を黙って延ばさない。監査 1 周目)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const authAt = nowSec - 29 * 24 * 3600;   // 29 日前にパスワードで入った人
    const old = generateTokenKeepingAuthAt(user.user, authAt)!;
    const res = await request(app).post('/api/sso/cli-login').set('Authorization', `Bearer ${old}`).send({ port: 51234, state: STATE, challenge: CHALLENGE });
    expect(res.status).toBe(200);
    const t = await exchange({ code: codeOf(res.body.url), verifier: VERIFIER });
    expect(t.status).toBe(200);
    const claims = jwt.decode(t.body.token) as { auth_at: number; exp: number };
    expect(claims.auth_at).toBe(authAt);
    expect(claims.exp).toBe(authAt + 30 * 24 * 3600);   // 今から 7 日ではなく、最初のログインから 30 日
  });

  it('★ 最初のログインから 30 日を過ぎていれば鍵を作らない (generateTokenKeepingAuthAt)', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    expect(generateTokenKeepingAuthAt(user.user, nowSec - 30 * 24 * 3600, nowSec)).toBeNull();
    const t = generateTokenKeepingAuthAt(user.user, nowSec - 3600, nowSec)!;
    expect((jwt.decode(t) as { exp: number }).exp).toBe(nowSec + 7 * 24 * 3600);
  });

  it('★ パスワードの変更待ちの人には、出さない (404)・替えない (400)', async () => {
    await getTestPool().query('UPDATE users SET must_change_password = true WHERE id = $1', [user.user.id]);
    expect((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).status).toBe(404);
    await getTestPool().query('UPDATE users SET must_change_password = false WHERE id = $1', [user.user.id]);
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    await getTestPool().query('UPDATE users SET must_change_password = true WHERE id = $1', [user.user.id]);
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(400);
  });

  it('★ 合札を出した後にゲストにした人には鍵を出さない', async () => {
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    await getTestPool().query(`UPDATE users SET role = 'guest' WHERE id = $1`, [user.user.id]);
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(400);
  });

  it('★ 合札は 1 回だけ (2 回目は替えない)', async () => {
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(200);
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(400);
  });

  it('★ verifier が違えば替えず、その合札は消える (正しい verifier でも 2 回目は無い)', async () => {
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    const bad = await exchange({ code, verifier: b64url(crypto.randomBytes(32)) });
    expect(bad.status).toBe(400);
    expect(bad.body).not.toHaveProperty('token');
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(400);
  });

  it('★ 60 秒を過ぎた合札は替えない', async () => {
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + CLI_CODE_TTL_MS + 1);
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(400);
  });

  it('★ 合札を出した後に止めた人には鍵を出さない', async () => {
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    await getTestPool().query('UPDATE users SET is_active = false WHERE id = $1', [user.user.id]);
    expect((await exchange({ code, verifier: VERIFIER })).status).toBe(400);
  });

  it.each([
    ['port が小さい', { port: 80, state: STATE, challenge: CHALLENGE }],
    ['port が大きい', { port: 70000, state: STATE, challenge: CHALLENGE }],
    ['port が文字', { port: '51234', state: STATE, challenge: CHALLENGE }],
    ['port が小数', { port: 51234.5, state: STATE, challenge: CHALLENGE }],
    ['state が崩れている', { port: 51234, state: 'ABC', challenge: CHALLENGE }],
    ['challenge が崩れている', { port: 51234, state: STATE, challenge: 'x'.repeat(42) }],
    ['challenge に = がある', { port: 51234, state: STATE, challenge: `${CHALLENGE.slice(0, 42)}=` }],
  ])('形が崩れていたら 400: %s', async (_n, body) => {
    expect((await start(user, body)).status).toBe(400);
  });

  it('★ 戻り先のホストは引数で変えられない (host を渡しても 127.0.0.1)', async () => {
    const res = await start(user, { port: 51234, state: STATE, challenge: CHALLENGE, host: 'evil.example.com' });
    expect(new URL(res.body.url).hostname).toBe('127.0.0.1');
  });

  it('ログインしていなければ 401', async () => {
    expect((await start(null, { port: 51234, state: STATE, challenge: CHALLENGE })).status).toBe(401);
  });

  it('★ ゲストと機械の口座には出さない (404)', async () => {
    const guest = await createTestUser({ login_id: 'GUEST1' });
    await getTestPool().query(`UPDATE users SET role = 'guest' WHERE id = $1`, [guest.user.id]);
    expect((await start(guest, { port: 51234, state: STATE, challenge: CHALLENGE })).status).toBe(404);
    const bot = await createTestUser({ login_id: 'BOT1' });
    await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    expect((await start(bot, { port: 51234, state: STATE, challenge: CHALLENGE })).status).toBe(404);
  });

  it('★ CLI_LOGIN が 1 でなければ 2 つの口とも 404', async () => {
    delete process.env.CLI_LOGIN;
    expect((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).status).toBe(404);
    expect((await exchange({ code: 'a'.repeat(43), verifier: VERIFIER })).status).toBe(404);
  });

  it('cli-token の形が崩れていたら 400', async () => {
    expect((await exchange({ code: 123, verifier: VERIFIER })).status).toBe(400);
    expect((await exchange({ code: 'a'.repeat(43), verifier: 'short' })).status).toBe(400);
    expect((await exchange({})).status).toBe(400);
  });

  it('★ 記録に合札・verifier・鍵を書かない', async () => {
    const lines: string[] = [];
    for (const lv of ['info', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(logger, lv).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); return logger; });
    }
    const code = codeOf((await start(user, { port: 51234, state: STATE, challenge: CHALLENGE })).body.url);
    const t = await exchange({ code, verifier: VERIFIER });
    await exchange({ code, verifier: VERIFIER });
    const all = lines.join('\n');
    expect(all).toContain('[cli-login]');
    expect(all).not.toContain(code);
    expect(all).not.toContain(VERIFIER);
    expect(all).not.toContain(t.body.token);
  });
});
