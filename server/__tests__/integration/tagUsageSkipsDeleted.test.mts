/**
 * タグの使用回数に、消した投稿を数えない (リファクタリングループ 38、12-01)
 *
 * ★ 投稿を消しても message_tags は残る (ソフト削除)。使用回数を数える 5 つの口
 *   (部屋のタグ一覧・候補・TODO タグ・全部屋の集計・bot の集計) は消えた投稿のタグも数えていた。
 *   タグから投稿を引く側 (検索など) は消えた投稿を出さないので、「3 件」と出て開くと 2 件、が起きた
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('タグの使用回数と消した投稿', () => {
  let token: string;
  let botToken: string;
  let roomId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const u = await createTestUser({ login_id: 'EMP381', display_name: 'タグの人' });
    const bot = await createTestUser({ login_id: 'BOT381', display_name: '数える bot' });
    await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    token = u.token;
    botToken = bot.token;
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`)
      .send({ name: 'タグの部屋', member_ids: [bot.user.id] })).body.room.id;

    // 「やること」(TODO) を 2 つの投稿に付け、1 つを消す
    expect((await request(app).post(`/api/rooms/${roomId}/tags`).set('Authorization', `Bearer ${token}`).send({ name: 'やること', is_todo: true })).status).toBe(201);
    const ids: string[] = [];
    for (const c of ['残す', '消す']) {
      const id = (await request(app).post(`/api/rooms/${roomId}/messages`).set('Authorization', `Bearer ${token}`).send({ content: c })).body.message.id;
      const r = await request(app).post(`/api/messages/${id}/tags`).set('Authorization', `Bearer ${token}`).send({ name: 'やること' });
      expect([200, 201]).toContain(r.status);
      ids.push(id);
    }
    expect((await request(app).delete(`/api/rooms/${roomId}/messages/${ids[1]}`).set('Authorization', `Bearer ${token}`)).status).toBe(200);
  });

  const get = (path: string, t = token) => request(app).get(path).set('Authorization', `Bearer ${t}`);
  const find = (tags: Array<{ name: string }>) => tags.find((x) => x.name === 'やること') as Record<string, unknown> | undefined;

  it('★ 部屋のタグ一覧', async () => {
    expect(find((await get(`/api/rooms/${roomId}/tags`)).body.tags)?.usage_count).toBe(1);
  });
  it('★ 候補 (suggest)', async () => {
    expect(find((await get(`/api/rooms/${roomId}/tags/suggest?q=${encodeURIComponent('や')}`)).body.tags)?.usage_count).toBe(1);
  });
  it('★ TODO タグ', async () => {
    expect(find((await get(`/api/rooms/${roomId}/tags/todo`)).body.tags)?.usage_count).toBe(1);
  });
  it('★ 全部屋の集計', async () => {
    expect(find((await get('/api/tags/all')).body.tags)?.total_usage).toBe(1);
  });
  it('★ bot の集計', async () => {
    expect(find((await get('/api/bot/tags', botToken)).body.tags)?.total_usage).toBe(1);
  });
  it('使われていないタグは 0 のまま一覧に出る', async () => {
    const id = (await request(app).post(`/api/rooms/${roomId}/messages`).set('Authorization', `Bearer ${token}`).send({ content: 'x' })).body.message.id;
    await request(app).post(`/api/messages/${id}/tags`).set('Authorization', `Bearer ${token}`).send({ name: '一度だけ' });
    await request(app).delete(`/api/rooms/${roomId}/messages/${id}`).set('Authorization', `Bearer ${token}`);
    const tag = (await get(`/api/rooms/${roomId}/tags`)).body.tags.find((x: { name: string }) => x.name === '一度だけ');
    expect(tag?.usage_count).toBe(0);
  });
});
