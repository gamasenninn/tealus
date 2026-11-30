/**
 * 改善ループ 146: 過去 14 日の 500 のうち、今も起きうるものを 400 / 404 にする
 * ★ bot の画像の口に欄の名前の違う添付 → 500 だった (multer の失敗が最後の受け口へ)
 * ★ 拡張子つきの無いファイル (sw.js など) → index.html で答えていた (ブラウザが HTML を sw として断る)
 * ★ offset に 20 桁の数 → 500 だった
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('改善ループ 146 の 500', () => {
  let bot: { token: string; user: { id: string } }, roomId: string;
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const me = await createTestUser({ login_id: 'EMP1461', display_name: '人' });
    bot = await createTestUser({ login_id: 'BOT1461', display_name: '班' });
    await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${me.token}`).send({ name: '部屋', member_ids: [bot.user.id] })).body.room.id;
  });

  it('★ bot の push-image に欄の名前の違う添付は 400', async () => {
    const res = await request(app).post('/api/bot/push-image').set('Authorization', `Bearer ${bot.token}`)
      .field('room_id', roomId).attach('file', Buffer.from('abc'), 'a.png');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/欄の名前/);
  });

  it('★ 無いファイル (拡張子つき) は 404。画面の道は今までどおり', async () => {
    const res = await request(app).get('/no-such-file-146.js');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).not.toMatch(/html/);
  });

  it('★ 検索の offset に 20 桁の数でも 500 にしない', async () => {
    const res = await request(app).get(`/api/bot/search?q=abc&offset=99999999999999999999`).set('Authorization', `Bearer ${bot.token}`);
    expect(res.status).toBe(200);
  });
});
