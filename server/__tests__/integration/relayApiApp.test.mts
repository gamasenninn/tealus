/**
 * 本物の app で /relay-api が置かれた場所を確かめる (2026-12-23)。中継の中身は relayProxy.test.mts
 *
 * ★ RELAY_URL が無いとき、画面 (index.html) へ落ちずに 404 の JSON が返る
 * ★ RELAY_URL がある (中継役は誰もいない port) とき、express.json() より前で中継される = 壊れた JSON でも 400 にならず中継の失敗 (5xx)
 */
import request from 'supertest';
import type { Express } from 'express';

let app: Express;
const saved = process.env.RELAY_URL;

beforeAll(() => {
  process.env.AGENT_PORT = '1';   // 本番の agent-server に飛ばさない (docs/05 §2a)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ({ app } = require('../../src/app.mts') as { app: Express });
});
afterEach(() => { if (saved === undefined) delete process.env.RELAY_URL; else process.env.RELAY_URL = saved; });

describe('app の /relay-api', () => {
  it.each(['/relay-api/v1/health', '/relay-api', '/relay-api/anything'])('RELAY_URL が無いと %s は 404 の JSON (画面へ落ちない)', async (p) => {
    delete process.env.RELAY_URL;
    const res = await request(app).get(p);
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('★ 中身を読まずに中継する (壊れた JSON でも express.json() の 400 にならない)', async () => {
    process.env.RELAY_URL = 'http://127.0.0.1:1';
    const res = await request(app).post('/relay-api/v1/publish').set('Content-Type', 'application/json').send('{not json');
    expect(res.status).toBeGreaterThanOrEqual(502);
    expect(res.status).toBeLessThanOrEqual(504);
  });
});
