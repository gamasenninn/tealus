import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

describe('Rooms API', () => {
  let user1: TestUser, user2: TestUser, user3: TestUser;

  beforeAll(async () => {
    await setupTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  beforeEach(async () => {
    await cleanTestDb();
    user1 = await createTestUser({ login_id: 'EMP001', display_name: '田中太郎' });
    user2 = await createTestUser({ login_id: 'EMP002', display_name: '鈴木花子' });
    user3 = await createTestUser({ login_id: 'EMP003', display_name: '佐藤次郎' });
  });

  // ============================================
  // POST /api/rooms (group)
  // ============================================
  describe('POST /api/rooms', () => {
    // ★ 2026-11-05 小野さん判断 2: 同じ名前のグループは作れるが、既にあることを知らせる (11-02 に EC の部屋が 2 つできた)。
    //   ボットの list_rooms は自分が入っている部屋しか返さないので、作る側は既存の同名の部屋に気づけなかった
    it('★ 同じ名前のグループが既にあれば、作ったうえで数を知らせる (前後の空白・大文字小文字は同じとみなす)', async () => {
      // #673 決めごと 7: RLS を効かせると、数えるのは自分が入っている部屋だけ (user2 が入っている 1 つは数え、入っていない 1 つは数えない)
      await request(app).post('/api/rooms').set('Authorization', `Bearer ${user1.token}`).send({ name: '飛行船ECサイト構築', member_ids: [user2.user.id] });
      await request(app).post('/api/rooms').set('Authorization', `Bearer ${user1.token}`).send({ name: '飛行船ECサイト構築' });
      const res = await request(app).post('/api/rooms').set('Authorization', `Bearer ${user2.token}`).send({ name: ' 飛行船ECサイト構築 ' });
      expect(res.status).toBe(201);
      expect(res.body.same_name_rooms).toBe(process.env.RLS_CONTEXT === '1' ? 1 : 2);
      const fresh = await request(app).post('/api/rooms').set('Authorization', `Bearer ${user2.token}`).send({ name: '別の名前' });
      expect(fresh.body.same_name_rooms).toBe(0);
    });

    it('should create a group room', async () => {
      const res = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({
          name: '開発チーム',
          member_ids: [user2.user.id, user3.user.id],
        });

      expect(res.status).toBe(201);
      expect(res.body.room.type).toBe('group');
      expect(res.body.room.name).toBe('開発チーム');
      expect(res.body.members).toHaveLength(3); // creator + 2 members
    });

    it('should set creator as admin', async () => {
      const res = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({
          name: '開発チーム',
          member_ids: [user2.user.id],
        });

      const creator = res.body.members.find((m: { user_id: string }) => m.user_id === user1.user.id);
      expect(creator.role).toBe('admin');
    });

    it('should reject without auth', async () => {
      const res = await request(app)
        .post('/api/rooms')
        .send({ name: '開発チーム', member_ids: [user2.user.id] });

      expect(res.status).toBe(401);
    });

    it('should reject without name', async () => {
      const res = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ member_ids: [user2.user.id] });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // POST /api/rooms/direct
  // ============================================
  describe('POST /api/rooms/direct', () => {
    it('should create a direct room between two users', async () => {
      const res = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      expect(res.status).toBe(201);
      expect(res.body.room.type).toBe('direct');
      expect(res.body.members).toHaveLength(2);
    });

    it('should return existing room if already created', async () => {
      const res1 = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      const res2 = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      expect(res2.status).toBe(200);
      expect(res2.body.room.id).toBe(res1.body.room.id);
    });

    it('should return same room regardless of who initiates', async () => {
      const res1 = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      const res2 = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user2.token}`)
        .send({ partner_id: user1.user.id });

      expect(res2.body.room.id).toBe(res1.body.room.id);
    });

    it('should reject without partner_id', async () => {
      const res = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({});

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // GET /api/rooms
  // ============================================
  describe('GET /api/rooms', () => {
    it('should return rooms the user belongs to', async () => {
      // Create a room with user1 and user2
      await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      // Create a room with user1 and user3
      await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'テストグループ', member_ids: [user3.user.id] });

      const res = await request(app)
        .get('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.rooms).toHaveLength(2);
    });

    it('should not return rooms the user does not belong to', async () => {
      // Create a room between user1 and user2
      await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      // user3 should not see it
      const res = await request(app)
        .get('/api/rooms')
        .set('Authorization', `Bearer ${user3.token}`);

      expect(res.status).toBe(200);
      expect(res.body.rooms).toHaveLength(0);
    });

    it('★ 最後の投稿のプレビューは 200 字で切る (AI の長文で一覧が 100 KB を超えていた、改善ループ 30)', async () => {
      const created = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '長文の部屋', member_ids: [user2.user.id] });
      const short = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '短文の部屋', member_ids: [user2.user.id] });
      const pool = getTestPool();
      await pool.query(
        `INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, $3, 'text'), ($4, $2, 'こんにちは', 'text')`,
        [created.body.room.id, user2.user.id, 'あ'.repeat(5000), short.body.room.id]
      );

      const res = await request(app)
        .get('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`);

      const long = res.body.rooms.find((r: { id: string }) => r.id === created.body.room.id);
      const shortRoom = res.body.rooms.find((r: { id: string }) => r.id === short.body.room.id);
      expect(long.last_message_content).toBe('あ'.repeat(200));
      expect(shortRoom.last_message_content).toBe('こんにちは');
    });
  });

  // ============================================
  // GET /api/rooms/:id
  // ============================================
  describe('GET /api/rooms/:id', () => {
    it('should return room details with members', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '開発チーム', member_ids: [user2.user.id, user3.user.id] });

      const roomId = createRes.body.room.id;

      const res = await request(app)
        .get(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.room.id).toBe(roomId);
      expect(res.body.room.name).toBe('開発チーム');
      expect(res.body.members).toHaveLength(3);
    });

    // ★ #591 プロフィールの「ひとこと」をメンバー一覧に出す (以前は書けるのに誰の画面にも出なかった)
    it('★ メンバーに「ひとこと」(status_message) を添える', async () => {
      await getTestPool().query("UPDATE users SET status_message = '外回り中' WHERE id = $1", [user2.user.id]);
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'ひとこと', member_ids: [user2.user.id] });
      expect(createRes.body.members.find((m: { user_id: string }) => m.user_id === user2.user.id).status_message).toBe('外回り中');
      const res = await request(app)
        .get(`/api/rooms/${createRes.body.room.id}`)
        .set('Authorization', `Bearer ${user1.token}`);
      const m2 = res.body.members.find((m: { user_id: string }) => m.user_id === user2.user.id);
      const m1 = res.body.members.find((m: { user_id: string }) => m.user_id === user1.user.id);
      expect(m2.status_message).toBe('外回り中');
      expect(m1.status_message).toBeNull();
    });

    // ★ #594 ゲストには自分以外のひとことを見せない (利用者一覧 GET /api/users と同じ方針)
    it('★ ゲストには、自分以外の「ひとこと」を返さない', async () => {
      await getTestPool().query("UPDATE users SET status_message = '外回り中' WHERE id = $1", [user2.user.id]);
      await getTestPool().query("UPDATE users SET status_message = 'ゲストです', role = 'guest' WHERE id = $1", [user3.user.id]);
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'ゲストあり', member_ids: [user2.user.id, user3.user.id] });
      const res = await request(app)
        .get(`/api/rooms/${createRes.body.room.id}`)
        .set('Authorization', `Bearer ${user3.token}`);
      expect(res.status).toBe(200);
      const byId = (id: string) => res.body.members.find((m: { user_id: string }) => m.user_id === id);
      expect(byId(user2.user.id).status_message ?? null).toBeNull();
      expect(byId(user3.user.id).status_message).toBe('ゲストです');   // 自分のは見える
      // 社内の人には今までどおり見える
      const res1 = await request(app).get(`/api/rooms/${createRes.body.room.id}`).set('Authorization', `Bearer ${user1.token}`);
      expect(res1.body.members.find((m: { user_id: string }) => m.user_id === user2.user.id).status_message).toBe('外回り中');
    });

    it('should reject access from non-member', async () => {
      const createRes = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      const roomId = createRes.body.room.id;

      const res = await request(app)
        .get(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user3.token}`);

      expect(res.status).toBe(403);
    });
  });

  // ============================================
  // DELETE /api/rooms/:id
  // ============================================
  describe('DELETE /api/rooms/:id', () => {
    it('should delete a solo bot-only room (creator + only member)', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'solo room' });

      const roomId = createRes.body.room.id;

      const res = await request(app)
        .delete(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.room_id).toBe(roomId);

      // Verify the room is gone (no longer appears in list)
      const listRes = await request(app)
        .get('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`);
      expect(listRes.status).toBe(200);
      const ids = listRes.body.rooms.map((r: { id: string }) => r.id);
      expect(ids).not.toContain(roomId);
    });

    it('should reject deletion when other members exist (409)', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'group with members', member_ids: [user2.user.id] });

      const roomId = createRes.body.room.id;

      const res = await request(app)
        .delete(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(409);
      expect(res.body.error).toContain('他のメンバー');
    });

    it('作った本人でなくても、ほかのメンバーがいれば消せない (409)', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'shared', member_ids: [user2.user.id] });
      const roomId = createRes.body.room.id;
      const res = await request(app)
        .delete(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user2.token}`);
      expect(res.status).toBe(409);
    });

    // ★ #643: 作った人がいなくなり、作っていない人が 1 人だけ残った部屋は、誰も消せなかった
    //   (退会は「メンバーがあなただけなので退会できません。部屋を削除してください」で断られるのに、削除の口は作った人だけだった)
    it('★ 自分しかいない部屋なら、作った本人でなくても消せる (#643)', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'left alone', member_ids: [user2.user.id] });
      const roomId = createRes.body.room.id;
      await getTestPool().query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, user1.user.id]);
      const res = await request(app)
        .delete(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user2.token}`);
      expect(res.status).toBe(200);
    });

    it('should reject deletion by non-member (403)', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'private' });

      const roomId = createRes.body.room.id;

      // user3 (not a member) tries to delete
      const res = await request(app)
        .delete(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user3.token}`);

      expect(res.status).toBe(403);
    });

    // ★ 2026-10-29 改善ループ 22 回目: メンバーの検査を種類の検査より先にした。無い部屋もメンバーでない部屋と同じ 403
    //   (以前は 404 で、部屋があるかどうかがメンバーでない人にも分かった)
    it('should return 403 for non-existent room (does not reveal existence)', async () => {
      const res = await request(app)
        .delete('/api/rooms/00000000-0000-0000-0000-000000000000')
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(403);
    });

    it('should reject deletion of direct room (group only)', async () => {
      const createRes = await request(app)
        .post('/api/rooms/direct')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ partner_id: user2.user.id });

      const roomId = createRes.body.room.id;

      const res = await request(app)
        .delete(`/api/rooms/${roomId}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('グループのみ');
    });

    it('should reject without auth', async () => {
      const createRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'private' });

      const roomId = createRes.body.room.id;

      const res = await request(app).delete(`/api/rooms/${roomId}`);
      expect(res.status).toBe(401);
    });
  });
});
