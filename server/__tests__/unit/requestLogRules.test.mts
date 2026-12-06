/**
 * 「誰が」の記録 (改善ループ 9 回目の B・C) の仕分けの規則を、口ごとに 1 本ずつ押さえる (2026-10-23 改善ループ 11 回目)
 *
 * ★ 統合テスト (integration/requestLog) の「既読・プッシュの登録・通行証の発行は残さない」は既読しか叩いていなかった。
 *   NOT_A_CHANGE の正規表現を触ると、通行証の発行 (1 日数百回) が [change] に流れ出しても気づけない。
 *   429 (ログインの連打の止め) と、機械 (is_bot) の除外も確かめていなかった
 * ★ ここは仕分けの規則だけを見る (本物の口の配線は integration/requestLog が見る)
 */
import express from 'express';
import request from 'supertest';
import { requestLog, quietQuery } from '../../src/middleware/requestLog.mts';
import { logger } from '../../src/utils/logger.mts';
import { resetRequestFlood } from '../../src/middleware/requestFlood.mts';

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
const lines = (spy: jest.SpyInstance, prefix: string): string[] =>
  spy.mock.calls.map((c) => String(c[0])).filter((s) => s.startsWith(prefix));
const settle = () => new Promise((r) => setImmediate(r));

function appAs(user: { id: string; is_bot?: boolean } | null, status = 200) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (user) (req as unknown as { user: unknown }).user = user; next(); });
  app.use(requestLog);
  app.all('*', (_req, res) => { res.status(status).json({ ok: status < 300 }); });
  return app;
}
const HUMAN = { id: 'aaaaaaaa-0000-0000-0000-000000000000' };

beforeEach(() => {
  info = jest.spyOn(logger, 'info').mockImplementation(() => logger as never);
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger as never);
});
afterEach(() => { info.mockRestore(); warn.mockRestore(); });

test.each([
  ['POST', '/api/rooms/r1/read'],
  ['POST', '/api/push/subscribe'],
  ['DELETE', '/api/push/subscribe'],
  ['POST', '/api/rooms/r1/app-pass'],
  ['POST', '/api/rooms/portal-links/p1/app-pass'],
  ['POST', '/api/auth/login'],
  ['POST', '/api/bot/heartbeat'],
])('日常の操作 %s %s は [change] に残さない', async (method, path) => {
  await (request(appAs(HUMAN)) as unknown as Record<string, (p: string) => request.Test>)[method.toLowerCase()](path).send({ x: 1 });
  await settle();
  expect(lines(info, '[change]')).toEqual([]);
});

test('設定を変える要求は [change] に残す (誰が・欄の名前だけ)', async () => {
  await request(appAs(HUMAN)).put('/api/rooms/r1').send({ message_edit_policy: 'sender' });
  await settle();
  expect(lines(info, '[change]')).toEqual(['[change] PUT /api/rooms/r1 200 by=aaaaaaaa fields=message_edit_policy']);
});

// ★ 改善ループ 14 回目: 頼まれていない機械の編集 (10-23 に出品業務ボットが 7 回) も残らなかった。
//   機械の編集・削除 (PUT/PATCH/DELETE) は頼んだ人が分からなくても for=- で残す (1 日に数件)。投稿 (POST) は今までどおり残さない
test('機械 (is_bot) の編集・削除は、頼んだ人が無くても for=- で [change] に残す', async () => {
  await request(appAs({ id: 'bbbbbbbb-0000-0000-0000-000000000000', is_bot: true })).put('/api/rooms/r1').send({ name: 'x' });
  await settle();
  expect(lines(info, '[change]')).toEqual(['[change] PUT /api/rooms/r1 200 by=bbbbbbbb for=- fields=name']);
});

// ★ 改善ループ 9 回目の D (2026-10-23): AI が代わりにした編集 (7 日で 98 件) は台帳に AI の名前で載るだけで、頼んだ人が残らなかった。
//   中継が付ける X-Tealus-Requester (#564) を、機械の編集・削除のときだけ [change] に添える
test('機械が頼まれて編集・削除したら、頼んだ人つきで [change] に残す', async () => {
  const bot = { id: 'cccccccc-0000-0000-0000-000000000000', is_bot: true };
  await request(appAs(bot)).put('/api/rooms/r1/messages/m1')
    .set('X-Tealus-Requester', 'dddddddd-1111-4111-8111-111111111111').send({ content: '直した' });
  await request(appAs(bot)).delete('/api/rooms/r1/messages/m2')
    .set('X-Tealus-Requester', 'dddddddd-1111-4111-8111-111111111111');
  await settle();
  expect(lines(info, '[change]')).toEqual([
    '[change] PUT /api/rooms/r1/messages/m1 200 by=cccccccc for=dddddddd fields=content',
    '[change] DELETE /api/rooms/r1/messages/m2 200 by=cccccccc for=dddddddd fields=-',
  ]);
});

test('機械の投稿 (POST) は頼まれていても残さない (1 日に数百行になる)', async () => {
  await request(appAs({ id: 'cccccccc-0000-0000-0000-000000000000', is_bot: true })).post('/api/rooms/r1/messages')
    .set('X-Tealus-Requester', 'dddddddd-1111-4111-8111-111111111111').send({ content: 'x' });
  await settle();
  expect(lines(info, '[change]')).toEqual([]);
});

test.each([401, 403, 429])('断られた要求 (%i) は [http-denied] に残す', async (status) => {
  await request(appAs(null, status)).post('/api/auth/login').send({ login_id: 'x', password: 'secret' });
  await settle();
  const l = lines(warn, '[http-denied]');
  expect(l).toHaveLength(1);
  expect(l[0]).toContain(`${status} POST /api/auth/login`);
  expect(l[0]).not.toContain('secret');
});

// ★ 改善ループ 41: 1 分に何十回も同じ口を叩く相手を warn に出す (11-04 の 11 万回は全部 debug で埋もれた)
test('★ 同じ相手が同じ口を 1 分に 60 回を超えて叩いたら [http-flood] を 1 行', async () => {
  resetRequestFlood();
  const app = appAs(HUMAN);
  for (let i = 0; i < 62; i++) await request(app).get('/api/config');
  await settle();
  expect(lines(warn, '[http-flood]').length).toBe(1);
});

/**
 * ★ 改善ループ 58 (2026-11-16): [http-denied] に「なぜ断ったか」(応答の error) を添える。
 *   11-15 の 403 (EC班の GET /api/bot/messages・出品業務の PUT) は、理由がログに無く、前後の行から推測するしかなかった。
 *   ★ 送られてきた本文 (パスワード等) は今までどおり書かない。書くのは本体が返した error の文だけ (120 字で切る)
 */
function appDenying(status: number, body: unknown) {
  const app = express();
  app.use(express.json());
  app.use(requestLog);
  app.all('*', (_req, res) => { res.status(status).json(body); });
  return app;
}

test('★★ 断った理由 (応答の error) を reason= で添える', async () => {
  await request(appDenying(403, { error: '機械のアカウントはメンバーを招待できません' })).post('/api/rooms/r1/members').send({ user_id: 'u' });
  await settle();
  const l = lines(warn, '[http-denied]');
  expect(l).toHaveLength(1);
  expect(l[0]).toContain('reason="機械のアカウントはメンバーを招待できません"');
});

test('理由が無い応答は reason=-。送られてきた本文は書かない', async () => {
  await request(appDenying(401, { ok: false })).post('/api/auth/login').send({ login_id: 'x', password: 'secret' });
  await settle();
  const l = lines(warn, '[http-denied]');
  expect(l[0]).toContain('reason=-');
  expect(l[0]).not.toContain('secret');
});

test('長い理由は 120 字で切り、改行と " を潰す', async () => {
  await request(appDenying(403, { error: `あ"い\nう${'x'.repeat(300)}` })).get('/api/rooms/r1');
  await settle();
  const l = lines(warn, '[http-denied]');
  expect(l[0]).toMatch(/reason="あ'い うx+…"$/);
  expect(l[0].length).toBeLessThan(400);
});

describe('成功した鼓動は記録に書かない (改善ループ 149)', () => {
  const { isQuietSuccess } = require('../../src/middleware/requestLog.mts') as typeof import('../../src/middleware/requestLog.mts');
  it('★ POST /api/bot/heartbeat の 2xx だけ書かない (1 分ごと × 機械の数で 1 日 5,800 行だった)', () => {
    expect(isQuietSuccess('POST', '/api/bot/heartbeat', 200)).toBe(true);
    expect(isQuietSuccess('POST', '/api/bot/heartbeat', 204)).toBe(true);
  });
  it('★ 失敗した鼓動・ほかの口は今までどおり書く', () => {
    expect(isQuietSuccess('POST', '/api/bot/heartbeat', 401)).toBe(false);
    expect(isQuietSuccess('POST', '/api/bot/heartbeat', 500)).toBe(false);
    expect(isQuietSuccess('GET', '/api/bot/heartbeat', 200)).toBe(false);
    expect(isQuietSuccess('POST', '/api/bot/push', 200)).toBe(false);
  });
});

// ★ 改善ループ 155: 記録に書く URL から、検索語と宛先の並びの中身を落とす (字数だけ残す)
describe('quietQuery (記録に書く URL)', () => {
  it('★ q と targets の値は字数だけ。ほかの鍵はそのまま', () => {
    expect(quietQuery('/api/bot/search?q=%E5%B1%B1%E7%94%B0&limit=10')).toBe('/api/bot/search?q=<2 字>&limit=10');
    expect(quietQuery('/api/rooms/r1/prompts/history?targets=a,b,c&limit=5')).toBe('/api/rooms/r1/prompts/history?targets=<5 字>&limit=5');
    expect(quietQuery('/api/bot/search?q=a+b')).toBe('/api/bot/search?q=<3 字>');
    expect(quietQuery('/api/admin/dictionary?search=abc&page=2')).toBe('/api/admin/dictionary?search=<3 字>&page=2');   // 改善ループ 157
  });

  it('問い合わせの無い URL・値の無い鍵・崩れた形はそのまま通す (落ちない)', () => {
    expect(quietQuery('/api/rooms')).toBe('/api/rooms');
    expect(quietQuery('/api/x?q')).toBe('/api/x?q');
    expect(quietQuery('/api/x?q=%E5')).toBe('/api/x?q=<3 字>');
  });
});
