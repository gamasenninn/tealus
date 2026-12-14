/**
 * webhook の受け口の署名検査 (2026-10-01)
 *
 * ★ 以前は「署名が付いているときだけ」検査していた。署名を付けなければ素通りだった
 * ★ 鍵が設定されているなら、署名の無い・合わない便は受け取らない (処理も呼ばない)
 * ★ 鍵が無い設定は、以前どおり受け取る (採用者の既存の設定を黙って止めない。起動時に警告する)
 */
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';

jest.mock('../../src/lib/logger.mts', () => ({ logger: {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
} }));
jest.mock('../../src/webhook/handler.mts', () => ({ handleWebhook: jest.fn(async () => {}) }));

import { createWebhookRouter, keepRawBody } from '../../src/webhook/routes.mts';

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
  it('以前どおり受け取る (既存の採用者の設定を止めない)', async () => {
    const { app, handle } = appWith('');
    const res = await request(app).post('/webhook/tealus').send(body);
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(1);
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
