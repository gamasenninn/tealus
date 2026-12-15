/**
 * LH 段階 0 — agent-server の「頼んだ人の鍵を出す口」(/lh/…) は同じマシンの CLI のための口。本体の /agent-api からは流さない
 * (docs/18 §8 の 10。今の中継 /tealus-scoped と同じ 2 重の守りの本体側)。
 * ★ テストでは agent-server が動いていないので、流した結果の失敗と区別できるよう、本体が自分で断った本文まで見る
 */
import request from 'supertest';
import { app } from '../../src/app.mts';

test('★ /agent-api/lh/… は agent-server へ流さず、本体が 404 で断る', async () => {
  const res = await request(app).post('/agent-api/lh/requester-key').send({ user_id: 'x' });
  expect(res.status).toBe(404);
  expect(res.body.error).toMatch(/中継しません/);
});

test('★ 大文字・重ねた斜線・符号化でも断る', async () => {
  for (const p of ['/agent-api/LH/requester-key', '/agent-api//lh/requester-key', '/agent-api/%6Ch/requester-key']) {
    const res = await request(app).post(p).send({});
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/中継しません/);
  }
});
