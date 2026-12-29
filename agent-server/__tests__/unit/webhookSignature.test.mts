/**
 * webhook の受け口の署名検査 (2026-10-01)
 *
 * ★ 以前は「署名が付いているときだけ」検査していた。署名を付けなければ素通りだった
 * ★ 鍵が設定されているなら、署名の無い・合わない便は受け取らない (処理も呼ばない)
 * ★ 鍵が無い設定は、以前どおり受け取る (採用者の既存の設定を黙って止めない。起動時に警告する)
 * ★★ #701 (2026-12-30): ただし鍵が無いときは、同じ機械 (127.0.0.1 / ::1) からの便だけ受け取る。
 *   以前は同じ網の誰でも、送り主の ID を管理者にした便を投げれば、その人として AI の道具を使わせられた
 */
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';

jest.mock('../../src/lib/logger.mts', () => ({ logger: {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
} }));
jest.mock('../../src/webhook/handler.mts', () => ({ handleWebhook: jest.fn(async () => {}) }));

import { createWebhookRouter, keepRawBody, isLoopbackAddress } from '../../src/webhook/routes.mts';

const SECRET = 'test-secret-for-signature';
const body = { event: 'message.created', data: { message: { id: 'm1' } } };
const sign = (secret: string, payload: unknown) =>
  `sha256=${crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex')}`;

function appWith(secret: string) {
  const handle = jest.fn(async (_b: unknown) => {});
  const app = express();
  app.use(express.json());
  app.use('/webhook', createWebhookRouter({ secret, handle }));
  return { app, handle };
}

describe('鍵が設定されているとき', () => {
  it('正しい署名なら受け取って処理する', async () => {
    const { app, handle } = appWith(SECRET);
    const res = await request(app).post('/webhook/tealus').set('X-Tealus-Signature', sign(SECRET, body)).send(body);
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('★ 署名が無ければ 401 (処理しない)', async () => {
    const { app, handle } = appWith(SECRET);
    const res = await request(app).post('/webhook/tealus').send(body);
    expect(res.status).toBe(401);
    expect(handle).not.toHaveBeenCalled();
  });

  it('★ 違う鍵の署名なら 401 (処理しない)', async () => {
    const { app, handle } = appWith(SECRET);
    const res = await request(app).post('/webhook/tealus').set('X-Tealus-Signature', sign('other', body)).send(body);
    expect(res.status).toBe(401);
    expect(handle).not.toHaveBeenCalled();
  });

  it('★ 形の崩れた署名でも 401 (落ちない)', async () => {
    const { app, handle } = appWith(SECRET);
    for (const sig of ['sha256=', 'sha256=zz', 'garbage', sign(SECRET, body) + '00']) {
      const res = await request(app).post('/webhook/tealus').set('X-Tealus-Signature', sig).send(body);
      expect(res.status).toBe(401);
    }
    expect(handle).not.toHaveBeenCalled();
  });
});

describe('鍵が無い設定', () => {
  it('同じ機械からの便は以前どおり受け取る (既存の採用者の設定を止めない)', async () => {
    const { app, handle } = appWith('');
    const res = await request(app).post('/webhook/tealus').send(body);
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  /** 送り元を別の機械に見せかける (supertest は 127.0.0.1 から繋ぐので) */
  function appFrom(secret: string, addr: string) {
    const handle = jest.fn(async (_b: unknown) => {});
    const app = express();
    app.use((req, _res, next) => { Object.defineProperty(req.socket, 'remoteAddress', { value: addr, configurable: true }); next(); });
    app.use(express.json());
    app.use('/webhook', createWebhookRouter({ secret, handle }));
    return { app, handle };
  }

  it('★ #701 別の機械からの便は 403 (処理しない)。X-Forwarded-For で 127.0.0.1 を名乗っても同じ', async () => {
    const { app, handle } = appFrom('', '192.0.2.10');
    expect((await request(app).post('/webhook/tealus').send(body)).status).toBe(403);
    expect((await request(app).post('/webhook/tealus').set('X-Forwarded-For', '127.0.0.1').send(body)).status).toBe(403);
    expect(handle).not.toHaveBeenCalled();
  });

  it('★ #701 鍵が無いとき、同じ機械でもブラウザからの便 (Origin つき) は 403。Origin が無ければ受け取る', async () => {
    const { app, handle } = appFrom('', '127.0.0.1');
    expect((await request(app).post('/webhook/tealus').set('Origin', 'http://evil.example').send(body)).status).toBe(403);
    expect(handle).not.toHaveBeenCalled();
    expect((await request(app).post('/webhook/tealus').send(body)).status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('★ 鍵があるときは Origin があっても署名で決める (今のまま)', async () => {
    const { app, handle } = appFrom(SECRET, '127.0.0.1');
    const res = await request(app).post('/webhook/tealus').set('Origin', 'http://example.test').set('X-Tealus-Signature', sign(SECRET, body)).send(body);
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('★ 鍵があるときは今のまま: 別の機械からでも正しい署名なら受け取る', async () => {
    const { app, handle } = appFrom(SECRET, '192.0.2.10');
    const res = await request(app).post('/webhook/tealus').set('X-Tealus-Signature', sign(SECRET, body)).send(body);
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['127.0.0.1', true], ['::1', true], ['::ffff:127.0.0.1', true], ['127.0.0.2', true],
    ['192.0.2.10', false], ['::ffff:192.0.2.10', false], ['10.0.0.1', false], [undefined, false], ['', false],
  ])('同じ機械の宛先か: %s → %s', (addr, want) => {
    expect(isLoopbackAddress(addr)).toBe(want);
  });
});

describe('★ 構造の見直し 15 (12-14): 署名は届いた生の本文で確かめる', () => {
  function appWithRaw(secret: string) {
    const handle = jest.fn(async (_b: unknown) => {});
    const app = express();
    app.use(express.json({ verify: keepRawBody }));
    app.use('/webhook', createWebhookRouter({ secret, handle }));
    return { app, handle };
  }
  // 送り手が組み直しと違う形で送っても (空白・\u 表記・数の書き方)、生の本文に付いた署名なら通る
  const raw = '{ "event": "message.created", "data": {"message": {"id": "m1", "content": "\u3042", "n": 1.0}} }';
  const signRaw = (secret: string, s: string) => `sha256=${crypto.createHmac('sha256', secret).update(s).digest('hex')}`;

  it('★ 生の本文への正しい署名なら受け取る (組み直した JSON とは文字が違っても)', async () => {
    const { app, handle } = appWithRaw(SECRET);
    const res = await request(app).post('/webhook/tealus')
      .set('Content-Type', 'application/json').set('X-Tealus-Signature', signRaw(SECRET, raw)).send(raw);
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('★ 組み直した JSON への署名は、生の本文と違えば受け取らない', async () => {
    const { app, handle } = appWithRaw(SECRET);
    const res = await request(app).post('/webhook/tealus')
      .set('Content-Type', 'application/json').set('X-Tealus-Signature', signRaw(SECRET, JSON.stringify(JSON.parse(raw)))).send(raw);
    expect(res.status).toBe(401);
    expect(handle).not.toHaveBeenCalled();
  });
});
