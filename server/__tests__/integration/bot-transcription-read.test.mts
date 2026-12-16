import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

/**
 * GET /api/bot/messages/:id/transcription — 文字起こしを読むだけの口 (12-16、LH の書かない鍵のため #692)。
 * ★ POST .../transcribe は「あれば返す・無ければ文字起こしして書く」なので、試験では流せない。
 *   この口は読むだけ。あれば POST の cached の返事と同じ形、無ければ { status: 'none' } (文字起こしを始めない)
 */
describe('GET /api/bot/messages/:id/transcription', () => {
  let bot: TestUser, user1: TestUser, outsider: TestUser, roomId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    bot = await createTestUser({ login_id: 'BOT001', display_name: 'Tealus Bot' });
    user1 = await createTestUser({ login_id: 'EMP001', display_name: '田中太郎' });
    outsider = await createTestUser({ login_id: 'EMP002', display_name: '部屋の外' });
    await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    const roomRes = await request(app).post('/api/rooms').set('Authorization', `Bearer ${user1.token}`)
      .send({ name: 'テストルーム', member_ids: [bot.user.id] });
    roomId = roomRes.body.room.id;
  });

  const video = async (withText: boolean) => {
    const pool = getTestPool();
    const id = (await pool.query(`INSERT INTO messages (room_id, sender_id, type, content) VALUES ($1, $2, 'video', NULL) RETURNING id`, [roomId, user1.user.id])).rows[0].id;
    await pool.query(`INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size) VALUES ($1, 'videos/d.mp4', 'd.mp4', 'video/mp4', 1024)`, [id]);
    if (withText) {
      await pool.query(`INSERT INTO voice_transcriptions (message_id, raw_text, formatted_text, status, version)
        VALUES ($1, 'v1', 'v1 整形', 'done', 1), ($1, 'v2', 'v2 整形', 'done', 2), ($1, NULL, NULL, 'pending', 3)`, [id]);
    }
    return id as string;
  };

  it('あれば、POST transcribe の cached の返事と同じ形 (最新の done)', async () => {
    const id = await video(true);
    const got = await request(app).get(`/api/bot/messages/${id}/transcription`).set('Authorization', `Bearer ${bot.token}`);
    const post = await request(app).post(`/api/bot/messages/${id}/transcribe`).set('Authorization', `Bearer ${bot.token}`).send({});
    expect(got.status).toBe(200);
    expect(got.body).toEqual(post.body);
    expect(got.body).toMatchObject({ status: 'done', cached: true, version: 2, formatted_text: 'v2 整形', message_type: 'video' });
  });

  it('★ 無ければ { status: none } で、文字起こしを始めない (行が増えない)', async () => {
    const id = await video(false);
    const got = await request(app).get(`/api/bot/messages/${id}/transcription`).set('Authorization', `Bearer ${bot.token}`);
    expect(got.status).toBe(200);
    expect(got.body).toEqual({ status: 'none', message_type: 'video' });
    const n = (await getTestPool().query('SELECT count(*) FROM voice_transcriptions WHERE message_id = $1', [id])).rows[0].count;
    expect(Number(n)).toBe(0);
  });

  it('部屋にいない AI には 403 か 404 (RLS)・無い投稿は 404・文字の投稿は 400', async () => {
    const id = await video(true);
    // ★ RLS が効いていると部屋の外からは投稿の行ごと見えないので 404 (効いていなければ 403)。どちらでも中身は返さない
    const out = await request(app).get(`/api/bot/messages/${id}/transcription`).set('Authorization', `Bearer ${outsider.token}`);
    expect([403, 404]).toContain(out.status);
    expect(out.body).not.toHaveProperty('formatted_text');
    expect((await request(app).get('/api/bot/messages/00000000-0000-4000-8000-000000000000/transcription').set('Authorization', `Bearer ${bot.token}`)).status).toBe(404);
    const t = (await getTestPool().query(`INSERT INTO messages (room_id, sender_id, type, content) VALUES ($1, $2, 'text', 'x') RETURNING id`, [roomId, user1.user.id])).rows[0].id;
    expect((await request(app).get(`/api/bot/messages/${t}/transcription`).set('Authorization', `Bearer ${bot.token}`)).status).toBe(400);
  });

  it('★ 頼んだ人の印があれば、その人が部屋にいないと 403 (scopeByMessage)', async () => {
    const id = await video(true);
    const res = await request(app).get(`/api/bot/messages/${id}/transcription`).set('Authorization', `Bearer ${bot.token}`).set('X-Tealus-Requester', outsider.user.id);
    expect(res.status).toBe(403);
    const ok = await request(app).get(`/api/bot/messages/${id}/transcription`).set('Authorization', `Bearer ${bot.token}`).set('X-Tealus-Requester', user1.user.id);
    expect(ok.status).toBe(200);
  });
});
