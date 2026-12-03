/**
 * #543 ID の形が壊れていても 500 にしない (400 で断る) / 壊れたスタンプで部屋の一覧を壊さない
 *
 * ★ 2026-10-09 の点検で: 部屋のメンバーの総当たり (outsiderSweep) は正しい形の ID で叩くので見えなかった。
 *   ID の形を確かめずに DB へ渡し、uuid への変換で落ちて 500 を返す口がいくつかあった
 * ★ スタンプは中身 (スタンプの ID) を確かめずに保存していたので、壊れた中身が 1 件入ると、
 *   その部屋の一覧を読むたびに全員 500 になった
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { postText } from '../helpers/postText.mts';

const BAD = 'not-a-uuid';

describe('#543 壊れた ID', () => {
  let token: string;
  let roomId: string;
  let msgId: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const u = await createTestUser({ login_id: 'EMP001', display_name: '自分' });
    token = u.token;
    roomId = (await request(app).post('/api/rooms').set(auth()).send({ name: '部屋', member_ids: [] })).body.room.id;
    msgId = (await postText(roomId).set(auth()).send({ content: 'タグを付ける投稿' })).body.message.id;
  });

  it('★★ 壊れた中身のスタンプは 400 で断り、部屋の一覧は読める', async () => {
    const res = await request(app).post(`/api/rooms/${roomId}/messages`).set(auth()).send({ type: 'stamp', content: BAD });
    expect(res.status).toBe(400);
    const list = await request(app).get(`/api/rooms/${roomId}/messages`).set(auth());
    expect(list.status).toBe(200);
  });

  it('★ 存在しないスタンプも 400', async () => {
    const res = await request(app).post(`/api/rooms/${roomId}/messages`).set(auth())
      .send({ type: 'stamp', content: '00000000-0000-4000-8000-000000000000' });
    expect(res.status).toBe(400);
  });

  it.each([
    ['GET', () => `/api/rooms/${roomId}/media?tag=${BAD}`, null],
    ['POST', () => `/api/rooms/${roomId}/media/forward`, { source_message_id: BAD }],
    ['GET', () => `/api/search?q=abc&tag_id=${BAD}`, null],
    ['GET', () => `/api/search?q=abc&room_id=${BAD}`, null],
    ['POST', () => `/api/rooms/${roomId}/members`, { user_id: BAD }],
    ['PUT', () => `/api/messages/${BAD}/transcription`, { text: 'x' }],
    ['GET', () => `/api/messages/${BAD}/transcription/history`, null],
    ['POST', () => `/api/messages/${BAD}/transcription/retranscribe`, {}],
    ['GET', () => `/api/bot/search?sender_id=${BAD}`, null],
    // ★ リファクタリングループ 18 (12-01): 形を確かめずに DB へ渡していた口
    ['POST', () => `/api/messages/${BAD}/tags`, { name: 'x' }],
    ['PATCH', () => `/api/messages/${msgId}/tags/${BAD}`, { is_done: true }],
    ['DELETE', () => `/api/messages/${msgId}/tags/${BAD}`, null],
    ['DELETE', () => `/api/rooms/${roomId}/tags/${BAD}`, null],
    ['GET', () => `/api/stamps/packs/${BAD}`, null],
    ['PUT', () => `/api/stamps/packs/${BAD}`, { name: 'x' }],
    ['DELETE', () => `/api/stamps/packs/${BAD}`, null],
    ['DELETE', () => `/api/stamps/${BAD}`, null],
    ['DELETE', () => `/api/rooms/${roomId}/members/${BAD}`, null],
    ['PUT', () => `/api/rooms/${roomId}/members/${BAD}/role`, { role: 'admin' }],
  ] as Array<[string, () => string, object | null]>)('★ %s %s は 500 にしない', async (method, path, body) => {
    const r = request(app)[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](path()).set(auth());
    const res = body ? await r.send(body) : await r;
    expect(res.status).toBeLessThan(500);
  });

  it('★ 管理: AI の応答の前後 (agent-logs/:id/context) と管理の口も 500 にしない (リファクタリングループ 18)', async () => {
    await getTestPool().query("UPDATE users SET role = 'admin' WHERE login_id = 'EMP001'");
    const res = await request(app).get(`/api/admin/agent-logs/${BAD}/context`).set(auth());
    expect(res.status).toBe(400);
    for (const [method, url] of [
      ['put', `/api/admin/users/${BAD}`], ['patch', `/api/admin/users/${BAD}/status`],
      ['put', `/api/admin/webhooks/${BAD}`], ['delete', `/api/admin/webhooks/${BAD}`], ['post', `/api/admin/webhooks/${BAD}/test`],
      ['put', `/api/admin/portal-links/${BAD}`], ['delete', `/api/admin/portal-links/${BAD}`],
      ['post', `/api/admin/dictionary/aliases/${BAD}/approve`], ['post', `/api/admin/dictionary/aliases/${BAD}/reject`],
      ['post', `/api/admin/dictionary/terms/${BAD}/reject`], ['post', `/api/admin/dictionary/terms/${BAD}/restore`],
      ['patch', `/api/admin/dictionary/terms/${BAD}`], ['patch', `/api/admin/dictionary/terms/${BAD}/reading`],
    ] as Array<['put' | 'patch' | 'delete' | 'post', string]>) {
      const r = await request(app)[method](url).set(auth()).send({});
      expect([url, r.status]).toEqual([url, 400]);
    }
  });
});
