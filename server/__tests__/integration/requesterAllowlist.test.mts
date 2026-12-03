/**
 * 「頼んだ人の印」(X-Tealus-Requester) が付いた呼び出しは、許した口だけ通す (リファクタリングループ 45、12-01 小野さん判断 B)
 *
 * ★ 印で絞っていたのは AI の口 (/api/bot) と投稿の口・部屋の作成だけで、タグ・文字起こし・検索・写真などの口は
 *   「AI の口座がその部屋にいるか」しか見ていなかった。口ごとに絞りを足す (A) と新しい口で足し忘れる
 *   (セキュリティチェックループの E でも 1 回起きた) ので、印があれば一覧の外を断る (既定で閉じる)
 * ★ 一覧: ログイン・/api/bot 全部・投稿の口・部屋の作成・部屋の削除 (tealus-mcp の道具が呼ぶ口、12-01 に全部数えた)。
 *   部屋の削除は今のまま許す (小野さんの返事待ち)。印の無い呼び出し (人の画面・cc ブリッジ) は何も変わらない
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { postText } from '../helpers/postText.mts';

describe('印つきの呼び出しは許した口だけ', () => {
  let bot: { token: string; id: string };
  let human: { token: string; id: string };
  let roomId: string;
  let messageId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const b = await createTestUser({ login_id: 'BOT451', display_name: '道具の bot' });
    const h = await createTestUser({ login_id: 'EMP451', display_name: '頼む人' });
    await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [b.user.id]);
    bot = { token: b.token, id: b.user.id };
    human = { token: h.token, id: h.user.id };
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${human.token}`)
      .send({ name: '両方いる部屋', member_ids: [bot.id] })).body.room.id;
    messageId = (await postText(roomId).set('Authorization', `Bearer ${bot.token}`)
      .send({ content: 'bot の投稿' })).body.message.id;
  });

  const asTool = (r: request.Test) => r.set('Authorization', `Bearer ${bot.token}`).set('X-Tealus-Requester', human.id);
  const REFUSED = 'AI の道具からはこの口を使えません';

  it.each([
    ['GET', () => `/api/search?q=bot`],
    ['GET', () => `/api/rooms/${roomId}/tags`],
    ['GET', () => `/api/tags/all`],
    ['GET', () => `/api/messages/${messageId}/tags`],
    ['GET', () => `/api/messages/${messageId}/transcription/history`],
    ['GET', () => `/api/rooms/${roomId}/media/gallery`],
    ['GET', () => `/api/rooms`],
    ['GET', () => `/api/rooms/${roomId}`],
    ['PUT', () => `/api/rooms/${roomId}`],
    ['GET', () => `/api/users`],
  ])('★ %s %s は 403', async (method, path) => {
    const res = await asTool(request(app)[method.toLowerCase() as 'get'](path()));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(REFUSED);
  });

  it('★ 一覧の口は今までどおり通る (/api/bot・投稿の編集・部屋の作成・部屋の削除)', async () => {
    expect((await asTool(request(app).get('/api/bot/rooms'))).status).toBe(200);
    expect((await asTool(request(app).put(`/api/rooms/${roomId}/messages/${messageId}`)).send({ content: '直した' })).status).toBe(200);
    expect((await asTool(request(app).get(`/api/rooms/${roomId}/messages`))).status).toBe(200);
    const created = await asTool(request(app).post('/api/rooms')).send({ name: 'bot だけの部屋', member_ids: [] });
    expect(created.status).toBe(201);
    expect((await asTool(request(app).delete(`/api/rooms/${created.body.room.id}`))).status).toBe(200);   // bot 1 人の部屋
    expect((await asTool(request(app).get('/api/bot/tasks'))).status).not.toBe(403);   // 別のルーター (/api/bot より前に付いている)
  });

  it('ログインは印があっても通る', async () => {
    const res = await request(app).post('/api/auth/login').set('X-Tealus-Requester', human.id).send({ login_id: 'BOT451', password: 'wrong' });
    expect(res.status).toBe(401);
  });

  it.each([
    ['GET', '/API/Search?q=x'],
    ['GET', '/api//search?q=x'],
    ['GET', '/api/search/?q=x'],
    ['HEAD', '/api/users'],
    ['PUT', '/api/rooms'],
    ['PATCH', '/api/rooms'],
    ['POST', '/api/rooms/00000000-0000-4000-8000-000000000001'],
    ['GET', '/api/rooms/x/messagesx'],
    ['GET', '/api/botx/rooms'],
  ])('★ 道の形・方法を変えても通らない: %s %s', async (method, path) => {
    const res = await asTool(request(app)[method.toLowerCase() as 'get'](path));
    expect(res.status).toBe(403);
  });

  it('★ 人の資格に印を付けても、一覧の外は 403 (印は誰でも付けられるが、絞る方向にしか効かない)', async () => {
    const res = await request(app).get(`/api/rooms/${roomId}/tags`).set('Authorization', `Bearer ${human.token}`).set('X-Tealus-Requester', human.id);
    expect(res.status).toBe(403);
  });

  it('★ 印が無ければ何も変わらない (bot・人とも)', async () => {
    expect((await request(app).get(`/api/rooms/${roomId}/tags`).set('Authorization', `Bearer ${bot.token}`)).status).toBe(200);
    expect((await request(app).get('/api/search?q=bot').set('Authorization', `Bearer ${human.token}`)).status).toBe(200);
  });
});
