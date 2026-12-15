/**
 * LH 段階 0 — CLI (tealus-lh) に「頼んだ人の鍵」を 1 本出す口 (docs/18 §8 の 10、12-15 決まり)。
 *
 * ★ CLI は agent-server とは別のプロセスなので、頼んだ人に絞る鍵 (requesterContext.mts) を自分では作れない。
 *   この口で 1 本もらい、今の中継 (/tealus-scoped/<鍵>) をそのまま使う (中継は作り直さない)。
 * ★ 守り (今の中継と同じ 2 重 + 合言葉 + 試験の口座だけ):
 *   - 合言葉が設定されていなければ口ごと無い (404)。本番に足しても、設定するまで何も開かない
 *   - このマシンの中からだけ (Cloudflare / nginx の印 x-forwarded-for・cf-ray があれば外から) → 403
 *   - 合言葉が違えば 403 / 試験の口座の一覧に無い人には出さない (本番の口座に鍵を出す口にしない、§9 の 9)
 *   - 本体側も /agent-api/lh を断る (server の agentApiLhBlock.test.mts)
 */
import express from 'express';
import request from 'supertest';
import { createLhRequesterKeyRoute } from '../../src/routes/lhRequesterKey.mts';

const TEST_USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';

function makeApp(over: { secret?: string; allowed?: string[] } = {}) {
  const issued: string[] = [];
  const dryRuns: boolean[] = [];
  const app = express();
  app.use(express.json());
  app.use('/lh', createLhRequesterKeyRoute({
    secret: () => over.secret ?? 'aikotoba-0123456789abcdef',
    allowedUserIds: () => over.allowed ?? [TEST_USER],
    issue: (id: string, opts: { dryRun: boolean }) => { issued.push(id); dryRuns.push(opts.dryRun); return 'tok-' + id.slice(0, 4); },
    scopedBase: () => 'http://127.0.0.1:4000/tealus-scoped',
  }));
  return { app, issued, dryRuns };
}
const post = (app: express.Express, body: unknown, headers: Record<string, string> = { 'x-lh-secret': 'aikotoba-0123456789abcdef' }) => {
  let r = request(app).post('/lh/requester-key');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(body as object);
};

describe('LH: CLI に頼んだ人の鍵を出す口', () => {
  it('試験の口座・合言葉が合う・このマシンの中から → 中継の URL を返す (鍵の期限つき)', async () => {
    const { app, issued } = makeApp();
    const res = await post(app, { user_id: TEST_USER });
    expect(res.status).toBe(200);
    expect(res.body.url).toBe('http://127.0.0.1:4000/tealus-scoped/tok-1111');
    expect(res.body.expires_in_sec).toBe(15 * 60);
    expect(issued).toEqual([TEST_USER]);
  });

  it('★ 出す鍵はいつも「書かない鍵」(試験で本物の部屋に書かない、docs/18 §4.7)', async () => {
    const { app, dryRuns } = makeApp();
    await post(app, { user_id: TEST_USER });
    expect(dryRuns).toEqual([true]);
  });

  it('★ 合言葉が設定されていなければ口ごと無い (404)。鍵は出さない', async () => {
    const { app, issued } = makeApp({ secret: '' });
    const res = await post(app, { user_id: TEST_USER });
    expect(res.status).toBe(404);
    expect(issued).toEqual([]);
  });

  it('★ 短すぎる合言葉は設定が無いのと同じに扱う (16 字未満)', async () => {
    const { app, issued } = makeApp({ secret: 'short' });
    const res = await post(app, { user_id: TEST_USER }, { 'x-lh-secret': 'short' });
    expect(res.status).toBe(404);
    expect(issued).toEqual([]);
  });

  it('合言葉が違う・無い → 403', async () => {
    const { app, issued } = makeApp();
    expect((await post(app, { user_id: TEST_USER }, { 'x-lh-secret': 'chigau-0123456789abcdef' })).status).toBe(403);
    expect((await post(app, { user_id: TEST_USER }, {})).status).toBe(403);
    expect(issued).toEqual([]);
  });

  it('★ Cloudflare / nginx の印 (x-forwarded-for・cf-ray) があれば外から来たもの → 403', async () => {
    const { app, issued } = makeApp();
    expect((await post(app, { user_id: TEST_USER }, { 'x-lh-secret': 'aikotoba-0123456789abcdef', 'x-forwarded-for': '203.0.113.5' })).status).toBe(403);
    expect((await post(app, { user_id: TEST_USER }, { 'x-lh-secret': 'aikotoba-0123456789abcdef', 'cf-ray': 'abc' })).status).toBe(403);
    expect(issued).toEqual([]);
  });

  it('★ 試験の口座の一覧に無い人には出さない (本番の口座に鍵を出す口にしない)', async () => {
    const { app, issued } = makeApp();
    const res = await post(app, { user_id: OTHER_USER });
    expect(res.status).toBe(403);
    expect(issued).toEqual([]);
  });

  it('★ 一覧が空なら誰にも出さない', async () => {
    const { app, issued } = makeApp({ allowed: [] });
    expect((await post(app, { user_id: TEST_USER })).status).toBe(403);
    expect(issued).toEqual([]);
  });

  it('user_id が無い・形が違う → 400', async () => {
    const { app, issued } = makeApp();
    expect((await post(app, {})).status).toBe(400);
    expect((await post(app, { user_id: 'not-a-uuid' })).status).toBe(400);
    expect(issued).toEqual([]);
  });
});
