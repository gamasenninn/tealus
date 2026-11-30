/**
 * お知らせに公開できるのは、ホームで読める種類だけ (2026-10-29 小野さん判断「9 絞る」)
 *
 * ★ 以前は system 以外すべてを公開でき、スタンプ (中身はスタンプの ID) やフォーム (中身は JSON) が
 *   ホームのお知らせに生のまま並んだ。公開を外す (非公開にする) のは種類によらずできる
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

describe('お知らせに公開できる種類', () => {
  let owner: TestUser, roomId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    owner = await createTestUser({ login_id: 'EMP901', display_name: '発信者' });
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '朝礼', member_ids: [] })).body.room.id;
    await getTestPool().query('UPDATE rooms SET is_announcement = true WHERE id = $1', [roomId]);
  });

  const insert = async (type: string, published = false) => (await getTestPool().query(
    'INSERT INTO messages (room_id, sender_id, content, type, is_published) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [roomId, owner.user.id, 'x', type, published])).rows[0].id as string;
  const publish = (id: string, is_published: boolean) => request(app)
    .patch(`/api/rooms/${roomId}/messages/${id}/publish`).set('Authorization', `Bearer ${owner.token}`).send({ is_published });

  it.each(['text', 'image', 'video', 'file', 'voice'])('★ %s は公開できる', async (type) => {
    expect((await publish(await insert(type), true)).status).toBe(200);
  });

  it.each(['stamp', 'form'])('★★ %s は公開できない (400)', async (type) => {
    const res = await publish(await insert(type), true);
    expect(res.status).toBe(400);
  });

  it('★ 公開済みのスタンプ (以前に公開したもの) は、非公開にはできる', async () => {
    expect((await publish(await insert('stamp', true), false)).status).toBe(200);
  });
  // ★ リファクタリングループ 28 (12-01): 公開の切り替えだけ、システム管理者を部屋の管理者として扱っていなかった
  //   (10-31 判断 5「システム管理者は部屋の管理者と同じ」。タグの削除・メンバーの操作は isRoomAdmin で両方見ている)
  it('★ 送り手でなくても、部屋の管理者・システム管理者は公開できる。ふつうのメンバーは 403', async () => {
    const member = await createTestUser({ login_id: 'EMP902', display_name: 'メンバー' });
    const sys = await createTestUser({ login_id: 'EMP903', display_name: 'システム管理者' });
    const roomAdmin = await createTestUser({ login_id: 'EMP904', display_name: '部屋の管理者' });
    await getTestPool().query("INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, 'admin')", [roomId, roomAdmin.user.id]);
    for (const u of [member, sys]) await getTestPool().query("INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, 'member')", [roomId, u.user.id]);
    await getTestPool().query("UPDATE users SET role = 'admin' WHERE id = $1", [sys.user.id]);
    const id = await insert('text');
    const as = (u: TestUser, v: boolean) => request(app).patch(`/api/rooms/${roomId}/messages/${id}/publish`).set('Authorization', `Bearer ${u.token}`).send({ is_published: v });
    expect((await as(member, true)).status).toBe(403);
    expect((await as(sys, true)).status).toBe(200);
    expect((await as(roomAdmin, false)).status).toBe(200);
  });
});
