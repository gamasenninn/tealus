/**
 * 構造の見直し D-3 (12-15 小野さん「消す」): 本体の /mcp 中継 (#264 の試作、tealus-mcp の HTTP 待ち受けへ流す) を消した。
 * ★ 以前は流した先 (3200) に誰もいないので 504 が返っていた。今は本体が流さず 404。画面 (index.html) も返さない
 */
import request from 'supertest';
import { app } from '../../src/app.mts';

test('★ /mcp は中継しない (404。画面も返さない)', async () => {
  for (const [method, p] of [['post', '/mcp'], ['get', '/mcp/health'], ['post', '/mcp/x']] as const) {
    const res = await request(app)[method](p).send({});
    expect(res.status).toBe(404);
    expect(res.text).not.toMatch(/<!doctype html>.*<div id="root">/is);
  }
});
