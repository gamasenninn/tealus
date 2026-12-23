/**
 * 遠くの機械の中継の口 /relay-api (2026-12-23、オブザーバー班の頼み・小野さん了承)
 *
 * ★ 本体は中身を読まずに中継役 (tealus-observer の relay) へ渡すだけ。認証・上限・中身の確かめは中継役がする
 *   (tealus-observer docs/relay-design.md §2)
 * ★ 守ること:
 *   - RELAY_URL が無ければ口は閉じている (明示の 404・画面へ落ちない)
 *   - 通す道は POST /v1/publish と GET /v1/health の 2 つだけ (デコード・/ の畳み込み・小文字化の後で比べる)
 *   - 中継役が止まっていたら、すぐに答える (60 秒掴まない)
 *   - Tealus のセッション (Cookie) を中継役へ渡さない
 *   - 中身は読まない (express.json() の前に置く = 生のまま届く)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { createRelayApi, RELAY_TIMEOUTS } from '../../src/lib/relayProxy.mts';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

let upstream: http.Server;
let upstreamUrl: string;
let seen: Seen[] = [];
const saved = process.env.RELAY_URL;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      res.setHeader('X-Observer-Relay', '1');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: 1, rejected: [] }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((r) => upstream.close(() => r())); });
beforeEach(() => { seen = []; delete process.env.RELAY_URL; });
afterEach(() => { if (saved === undefined) delete process.env.RELAY_URL; else process.env.RELAY_URL = saved; });

/** app.mts と同じ並び: 中継 → express.json() → 画面の代わり (落ちてきたら 299 で分かる) */
function makeApp() {
  const app = express();
  app.use('/relay-api', createRelayApi());
  app.use(express.json());
  app.use((_req, res) => { res.status(299).send('fell through'); });
  return app;
}

const BODY = '{"items":[{"channel":"metrics","payload":{"cpu":1}}]}';

describe('/relay-api の中継', () => {
  test('RELAY_URL が無ければ閉じている (404・中継役へ行かない・画面へ落ちない)', async () => {
    const res = await request(makeApp()).post('/relay-api/v1/publish').set('Content-Type', 'application/json').send(BODY);
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
    const h = await request(makeApp()).get('/relay-api/v1/health');
    expect(h.status).toBe(404);
  });

  test('POST /v1/publish は中身をそのまま中継役へ渡し、答えもそのまま返す', async () => {
    process.env.RELAY_URL = upstreamUrl + '/';
    const res = await request(makeApp()).post('/relay-api/v1/publish')
      .set('Content-Type', 'application/json').set('Authorization', 'Bearer k1').send(BODY);
    expect(res.status).toBe(200);
    expect(res.headers['x-observer-relay']).toBe('1');
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/v1/publish');
    expect(seen[0].body).toBe(BODY);                       // ★ 読んでいない (生のまま)
    expect(seen[0].headers.authorization).toBe('Bearer k1'); // 鍵は中継役が確かめる
  });

  test('GET /v1/health も通す', async () => {
    process.env.RELAY_URL = upstreamUrl;
    const res = await request(makeApp()).get('/relay-api/v1/health');
    expect(res.status).toBe(200);
    expect(seen[0].url).toBe('/v1/health');
  });

  test('★ Cookie は中継役へ届かない', async () => {
    process.env.RELAY_URL = upstreamUrl;
    await request(makeApp()).post('/relay-api/v1/publish').set('Cookie', 'session=abc').set('Content-Type', 'application/json').send(BODY);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers.cookie).toBeUndefined();
  });

  test.each([
    ['GET', '/relay-api/v1/publish'],
    ['POST', '/relay-api/v1/health'],
    ['GET', '/relay-api/v1/machines'],
    ['GET', '/relay-api/'],
    ['GET', '/relay-api/v1/publish/x'],
    ['GET', '/relay-api/v1/health?x=1/../../admin'],
    ['POST', '/relay-api/v1/../admin'],
  ])('許した 2 つ以外は 404 (%s %s)', async (method, url) => {
    process.env.RELAY_URL = upstreamUrl;
    const r = request(makeApp());
    const res = method === 'GET' ? await r.get(url) : await r.post(url).set('Content-Type', 'application/json').send(BODY);
    if (url.includes('?')) {
      // 道は /v1/health なので通るが、問い合わせの文字は中継役へ渡さない
      expect(res.status).toBe(200);
      expect(seen[0].url).toBe('/v1/health');
      return;
    }
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  test.each([
    '/relay-api/V1/Publish',
    '/relay-api//v1//publish',
    '/relay-api/v1/%70ublish',
  ])('★ 書き方を変えても同じ道として比べ、決まった道で渡す (%s)', async (url) => {
    process.env.RELAY_URL = upstreamUrl;
    const res = await request(makeApp()).post(url).set('Content-Type', 'application/json').send(BODY);
    expect(res.status).toBe(200);
    expect(seen[0].url).toBe('/v1/publish');
  });

  test('壊れたエンコードは 400 (中継役へ行かない)', async () => {
    process.env.RELAY_URL = upstreamUrl;
    const res = await request(makeApp()).post('/relay-api/v1/%E0%A4%A').send(BODY);
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  test.each([
    ['HEAD', '/relay-api/v1/health'],
    ['GET', '/relay-api/v1/health/'],
    ['GET', '/relay-api/v1/%252Fhealth'],
  ])('許した道の崩れも 404 (%s %s)', async (method, url) => {
    process.env.RELAY_URL = upstreamUrl;
    const r = request(makeApp());
    const res = method === 'HEAD' ? await r.head(url) : await r.get(url);
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  test('%2F は / に直してから比べ、決まった道で渡す', async () => {
    process.env.RELAY_URL = upstreamUrl;
    const res = await request(makeApp()).post('/relay-api/v1%2Fpublish').set('Content-Type', 'application/json').send(BODY);
    expect(res.status).toBe(200);
    expect(seen[0].url).toBe('/v1/publish');
  });

  test('★★ 中継役が黙ったら、接続を壊さず 504 を返す (ソケットの時間切れは中継役を待つ時間より長い・監査 40 周目)', async () => {
    const silent = http.createServer(() => { /* 答えない */ });
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    try {
      process.env.RELAY_URL = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
      const app = express();
      app.use('/relay-api', createRelayApi({ proxyTimeoutMs: 300, socketTimeoutMs: 600 }));
      const res = await request(app).post('/relay-api/v1/publish').set('Content-Type', 'application/json').send(BODY);
      expect(res.status).toBe(504);
    } finally {
      silent.closeAllConnections();
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  test('時間の決まりが逆 (ソケット ≦ 中継役を待つ) なら作らない', () => {
    expect(() => createRelayApi({ proxyTimeoutMs: 1000, socketTimeoutMs: 1000 })).toThrow();
    expect(RELAY_TIMEOUTS.socketTimeoutMs).toBeGreaterThan(RELAY_TIMEOUTS.proxyTimeoutMs);
    expect(RELAY_TIMEOUTS.proxyTimeoutMs).toBe(15000);
  });

  test('★ 中継役が止まっていたら、すぐ 5xx が返る (掴まない)', async () => {
    process.env.RELAY_URL = 'http://127.0.0.1:1';
    const started = Date.now();
    const res = await request(makeApp()).post('/relay-api/v1/publish').set('Content-Type', 'application/json').send(BODY);
    expect(res.status).toBeGreaterThanOrEqual(502);
    expect(res.status).toBeLessThanOrEqual(504);
    expect(res.headers['x-observer-relay']).toBeUndefined();   // 送る側は「中継役の答えでない」と分かる
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
