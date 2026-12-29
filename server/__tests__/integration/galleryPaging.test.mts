/**
 * #701 の 3-2: ギャラリーのページ送りの並びを決まる形にする。
 * ★ 直す前は ORDER BY m.created_at DESC だけで、同じ時刻の投稿・1 つの投稿に添付が複数あると並びが決まらず、
 *   ページの境 (OFFSET) で同じ添付が 2 回出たり、どのページにも出ない添付ができたりした
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

describe('ギャラリーのページ送り: 重なりも抜けもない (#701)', () => {
  let owner: TestUser, roomId: string;
  const all: string[] = [];

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    all.length = 0;
    owner = await createTestUser({ login_id: 'EMP701', display_name: 'ギャラリー' });
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '写真の部屋', member_ids: [] })).body.room.id;
    const pool = getTestPool();
    // 投稿 20 件を同じ時刻に・それぞれ添付 3 枚 (添付も同じ時刻)
    for (let i = 0; i < 20; i++) {
      const { rows: [m] } = await pool.query<{ id: string }>(
        `INSERT INTO messages (room_id, sender_id, content, type, created_at)
         VALUES ($1, $2, '', 'image', '2026-12-01T00:00:00Z') RETURNING id`, [roomId, owner.user.id]);
      for (let j = 0; j < 3; j++) {
        const { rows: [mm] } = await pool.query<{ id: string }>(
          `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, created_at)
           VALUES ($1, $2, $3, 'image/png', 10, '2026-12-01T00:00:00Z') RETURNING id`,
          [m.id, `images/g-${i}-${j}.png`, `g-${i}-${j}.png`]);
        all.push(mm.id);
      }
    }
  });

  test('7 件ずつ送ると、60 枚が 1 回ずつ出る', async () => {
    const seen: string[] = [];
    for (let offset = 0; offset < 70; offset += 7) {
      const res = await request(app).get(`/api/rooms/${roomId}/media/gallery?limit=7&offset=${offset}`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.media.map((x: { id: string }) => x.id));
      if (!res.body.has_more) break;
    }
    expect(seen.length).toBe(60);
    expect(new Set(seen).size).toBe(60);
    expect([...seen].sort()).toEqual([...all].sort());
  });

  test('1 つの投稿の添付はページの中で続けて並ぶ (投稿 id の新しい順で決まる)', async () => {
    const res = await request(app).get(`/api/rooms/${roomId}/media/gallery?limit=60`)
      .set('Authorization', `Bearer ${owner.token}`);
    const msgIds: string[] = res.body.media.map((x: { message_id: string }) => x.message_id);
    const runs = msgIds.filter((id, i) => i === 0 || msgIds[i - 1] !== id);
    expect(runs.length).toBe(20);
  });
});
