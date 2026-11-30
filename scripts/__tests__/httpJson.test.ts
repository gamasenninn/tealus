/**
 * scripts の道具の共通の API 呼び出し (リファクタリングループ 31、12-01)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { requestJson } from '../httpJson.ts';

let server: http.Server;
let base: string;
const seen: Array<{ method?: string; url?: string; auth?: string; body: string }> = [];
let reply: (res: http.ServerResponse) => void = () => {};   // 各テストの前に入れ直す

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body }); reply(res); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => { seen.length = 0; reply = (res) => { res.end('{"ok":true}'); }; });

describe('requestJson', () => {
  it('★ 問い合わせ部 (?limit=5) をそのまま送る (例の bot 2 本は捨てていた)', async () => {
    await requestJson(base, 'GET', '/api/bot/messages?room_id=r1&limit=5');
    expect(seen[0].url).toBe('/api/bot/messages?room_id=r1&limit=5');
  });

  it('本文と鍵を付けて送り、JSON で返す', async () => {
    const r = await requestJson<{ ok: boolean }>(base, 'POST', '/api/bot/push', { body: { text: 'こんにちは' }, token: 'tok' });
    expect(r).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ method: 'POST', auth: 'Bearer tok', body: JSON.stringify({ text: 'こんにちは' }) });
  });

  it('本文が null なら送らない (GET に "null" を付けない)', async () => {
    await requestJson(base, 'GET', '/api/rooms', { body: null });
    expect(seen[0].body).toBe('');
  });

  it('★ JSON でない応答 (502 の HTML) で落ちず { raw } を返す', async () => {
    reply = (res) => { res.statusCode = 502; res.end('<html>Bad Gateway</html>'); };
    await expect(requestJson(base, 'GET', '/x')).resolves.toEqual({ raw: '<html>Bad Gateway</html>' });
  });

  it('★ 応答が来なければ時間切れで投げる', async () => {
    reply = () => { /* 返さない */ };
    await expect(requestJson(base, 'GET', '/slow', { timeoutMs: 100 })).rejects.toThrow('応答しません');
  });
});
