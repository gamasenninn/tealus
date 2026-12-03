import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { postText } from '../helpers/postText.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

describe('Tags API', () => {
  let user1: TestUser, user2: TestUser, roomId: string, messageId: string;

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

    // Create room
    const roomRes = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ name: 'テストルーム', member_ids: [user2.user.id] });
    roomId = roomRes.body.room.id;

    // Create message
    const msgRes = await postText(roomId)
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ content: 'テストメッセージ' });
    messageId = msgRes.body.message.id;
  });

  // ★ リファクタリングループ 35 (12-01): 「名前で探して無ければ作る」が 2 か所に写されていて、どちらも探してから作る 2 手だった。
  //   同時に同じ名前で来ると、遅れた方が重複の制約 (room_id, name) に当たって 500 を返した (投稿へのタグ付けも同じ)
  describe('同時に同じ名前のタグを作る・付ける (リファクタリングループ 35)', () => {
    it('★ 部屋のタグ: 同時に 5 回作っても全部成功し、タグは 1 つ', async () => {
      const auth = { Authorization: `Bearer ${user1.token}` };
      const res = await Promise.all(Array.from({ length: 5 }, () => request(app).post(`/api/rooms/${roomId}/tags`).set(auth).send({ name: '同時' })));
      expect(res.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
      expect(new Set(res.map((r) => r.body.tag.id)).size).toBe(1);
    });

    it('★ 投稿へのタグ付け (名前で): 同時に 5 回付けても全部成功し、付くのは 1 つ', async () => {
      const auth = { Authorization: `Bearer ${user1.token}` };
      const res = await Promise.all(Array.from({ length: 5 }, () => request(app).post(`/api/messages/${messageId}/tags`).set(auth).send({ name: '同時に付ける' })));
      expect(res.every((r) => r.status === 200 || r.status === 201)).toBe(true);
      const n = await getTestPool().query('SELECT count(*)::int n FROM message_tags WHERE message_id = $1', [messageId]);
      expect(n.rows[0].n).toBe(1);
    });
  });

  // ============================================
  // POST /api/rooms/:id/tags — タグ作成
  // ============================================
  describe('POST /api/rooms/:id/tags', () => {
    it('should create a tag', async () => {
      const res = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合宿' });

      expect(res.status).toBe(201);
      expect(res.body.tag.name).toBe('合宿');
      expect(res.body.tag.room_id).toBe(roomId);
    });

    it('should return existing tag if duplicate name', async () => {
      await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合宿' });

      const res = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合宿' });

      expect(res.status).toBe(200);
      expect(res.body.tag.name).toBe('合宿');
    });

    it('should reject empty name', async () => {
      const res = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '' });

      expect(res.status).toBe(400);
    });

    it('should reject non-member', async () => {
      const user3 = await createTestUser({ login_id: 'EMP003', display_name: '佐藤次郎' });
      const res = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user3.token}`)
        .send({ name: 'テスト' });

      expect(res.status).toBe(403);
    });
  });

  // ============================================
  // GET /api/rooms/:id/tags — ルーム内タグ一覧
  // ============================================
  describe('GET /api/rooms/:id/tags', () => {
    it('should return tags with usage count', async () => {
      // Create tags
      const tag1Res = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合宿' });

      await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'UI設計' });

      // Tag a message
      await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tag1Res.body.tag.id });

      const res = await request(app)
        .get(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      // デフォルト TODO タグ + 手動作成2つ = 3つ（ただし usage_count 順）
      expect(res.body.tags.length).toBeGreaterThanOrEqual(2);
      // 使用中のタグが先に来る
      const usedTag = res.body.tags.find((t: { name: string }) => t.name === '合宿');
      expect(usedTag).toBeDefined();
      expect(usedTag.usage_count).toBe(1);
    });

    it('should return empty array for no tags', async () => {
      const res = await request(app)
        .get(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      // デフォルト TODO タグが存在するので完全に空にはならない
      const nonTodoTags = res.body.tags.filter((t: { is_todo: boolean }) => !t.is_todo);
      expect(nonTodoTags).toEqual([]);
    });
  });

  // ============================================
  // GET /api/rooms/:id/tags/suggest?q= — サジェスト
  // ============================================
  describe('GET /api/rooms/:id/tags/suggest', () => {
    it('should suggest tags by prefix', async () => {
      await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合宿' });

      await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合同会議' });

      await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'UI設計' });

      const res = await request(app)
        .get(`/api/rooms/${roomId}/tags/suggest?q=合`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.tags.length).toBe(2);
      expect(res.body.tags.every((t: { name: string }) => t.name.startsWith('合'))).toBe(true);
    });

    it('★ % と _ は文字として探す (リファクタリングループ 17。以前は「_」で全部のタグが出た)', async () => {
      for (const name of ['UI設計', '100%達成']) {
        await request(app).post(`/api/rooms/${roomId}/tags`).set('Authorization', `Bearer ${user1.token}`).send({ name });
      }
      const under = await request(app).get(`/api/rooms/${roomId}/tags/suggest?q=_`).set('Authorization', `Bearer ${user1.token}`);
      expect(under.body.tags).toEqual([]);
      const pct = await request(app).get(`/api/rooms/${roomId}/tags/suggest?q=${encodeURIComponent('100%')}`).set('Authorization', `Bearer ${user1.token}`);
      expect(pct.body.tags.map((t: { name: string }) => t.name)).toEqual(['100%達成']);
    });
  });

  // ============================================
  // DELETE /api/rooms/:id/tags/:tagId — ルームのタグ削除（カスケード）
  // ============================================
  describe('DELETE /api/rooms/:id/tags/:tagId', () => {
    it('should delete a tag from the room', async () => {
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '削除対象' });

      const res = await request(app)
        .delete(`/api/rooms/${roomId}/tags/${tagRes.body.tag.id}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);

      // 一覧から消えていること
      const list = await request(app)
        .get(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(list.body.tags.find((t: { name: string }) => t.name === '削除対象')).toBeUndefined();
    });

    it('should cascade-remove the tag from tagged messages', async () => {
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '使用中タグ' });

      // メッセージに付与
      await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tagRes.body.tag.id });

      // 使用中でも削除できる（カスケード）
      const res = await request(app)
        .delete(`/api/rooms/${roomId}/tags/${tagRes.body.tag.id}`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(res.status).toBe(200);

      // メッセージからも外れていること
      const msgTags = await request(app)
        .get(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(msgTags.body.tags.find((t: { name: string }) => t.name === '使用中タグ')).toBeUndefined();
    });

    it('should 404 for a tag that does not exist in the room', async () => {
      const res = await request(app)
        .delete(`/api/rooms/${roomId}/tags/00000000-0000-0000-0000-000000000000`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(404);
    });

    it('should not delete a tag belonging to another room', async () => {
      // 別ルームを作りそこにタグを作成
      const otherRoomRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '別ルーム', member_ids: [user2.user.id] });
      const otherRoomId = otherRoomRes.body.room.id;

      const otherTag = await request(app)
        .post(`/api/rooms/${otherRoomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '他ルームタグ' });

      // roomId 経由で別ルームのタグを消そうとしても 404
      const res = await request(app)
        .delete(`/api/rooms/${roomId}/tags/${otherTag.body.tag.id}`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(res.status).toBe(404);

      // 別ルーム側にはまだ残っている
      const list = await request(app)
        .get(`/api/rooms/${otherRoomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(list.body.tags.find((t: { name: string }) => t.name === '他ルームタグ')).toBeDefined();
    });

    it('should reject non-member', async () => {
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '権限テスト' });

      const user3 = await createTestUser({ login_id: 'EMP003', display_name: '佐藤次郎' });
      const res = await request(app)
        .delete(`/api/rooms/${roomId}/tags/${tagRes.body.tag.id}`)
        .set('Authorization', `Bearer ${user3.token}`);

      expect(res.status).toBe(403);
    });
  });

  // ============================================
  // POST /api/messages/:id/tags — メッセージにタグ付け
  // ============================================
  describe('POST /api/messages/:id/tags', () => {
    // ★ リファクタリングループ 27 (12-01): 消した投稿にもタグを付け外しでき、部屋に message:tags を配っていた。
    //   bot の口 (タグの済み) は消した投稿を断っていた。人の口も揃える
    it('★ 消した投稿にはタグを付け外しできない (404)', async () => {
      const tag = (await request(app).post(`/api/messages/${messageId}/tags`).set('Authorization', `Bearer ${user1.token}`).send({ name: 'TODO' })).body.tag;
      await getTestPool().query('UPDATE messages SET is_deleted = true WHERE id = $1', [messageId]);
      const auth = { Authorization: `Bearer ${user1.token}` };
      expect((await request(app).post(`/api/messages/${messageId}/tags`).set(auth).send({ name: '重要' })).status).toBe(404);
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${tag.id}`).set(auth).send({ is_done: true })).status).toBe(404);
      expect((await request(app).delete(`/api/messages/${messageId}/tags/${tag.id}`).set(auth)).status).toBe(404);
    });

    it('★ 済みの印は真偽値だけ (400)・付いていないタグは 404 (以前はどちらも success)', async () => {
      const tag = (await request(app).post(`/api/messages/${messageId}/tags`).set('Authorization', `Bearer ${user1.token}`).send({ name: 'TODO' })).body.tag;
      const auth = { Authorization: `Bearer ${user1.token}` };
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${tag.id}`).set(auth).send({ is_done: 'abc' })).status).toBe(400);
      const other = (await request(app).post(`/api/rooms/${roomId}/tags`).set(auth).send({ name: '付けていない' })).body.tag;
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${other.id}`).set(auth).send({ is_done: true })).status).toBe(404);
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${tag.id}`).set(auth).send({ is_done: true })).status).toBe(200);
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${tag.id}`).set(auth).send({ is_done: 'yes' })).status).toBe(400);   // 以前は真として通った
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${tag.id}`).set(auth).send({ priority: 'abc' })).status).toBe(400);
      expect((await request(app).patch(`/api/messages/${messageId}/tags/${tag.id}`).set(auth).send({ is_done: null, priority: 2 })).status).toBe(200);   // 優先度だけの直し
      expect((await request(app).delete(`/api/messages/${messageId}/tags/${other.id}`).set(auth)).status).toBe(404);   // 付いていないタグを外す
      expect((await request(app).get(`/api/messages/${messageId}/tags`).set(auth)).status).toBe(200);
    });

    it('should add a tag to a message', async () => {
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '重要' });

      const res = await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tagRes.body.tag.id });

      expect(res.status).toBe(201);
    });

    it('should add tag by name (auto-create)', async () => {
      const res = await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '新しいタグ' });

      expect(res.status).toBe(201);
      expect(res.body.tag.name).toBe('新しいタグ');
    });

    it('should not duplicate tag on same message', async () => {
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'テスト' });

      await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tagRes.body.tag.id });

      const res = await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tagRes.body.tag.id });

      expect(res.status).toBe(200); // idempotent
    });
  });

  // ============================================
  // DELETE /api/messages/:id/tags/:tagId — タグ解除
  // ============================================
  describe('DELETE /api/messages/:id/tags/:tagId', () => {
    it('should remove a tag from a message', async () => {
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '削除テスト' });

      await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tagRes.body.tag.id });

      const res = await request(app)
        .delete(`/api/messages/${messageId}/tags/${tagRes.body.tag.id}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
    });
  });

  // ============================================
  // GET /api/messages/:id/tags — メッセージのタグ取得
  // ============================================
  describe('GET /api/messages/:id/tags', () => {
    it('should return tags on a message', async () => {
      const tag1 = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'タグA' });

      const tag2 = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: 'タグB' });

      await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tag1.body.tag.id });

      await request(app)
        .post(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tag2.body.tag.id });

      const res = await request(app)
        .get(`/api/messages/${messageId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.tags.length).toBe(2);
      // ★ 改善ループ 118: 画面の型 (client/src/types.ts の MessageTag) は「id で返り、tag_id は無い」に合わせてある
      const ids = res.body.tags.map((t: { id: string }) => t.id).sort();
      expect(ids).toEqual([tag1.body.tag.id, tag2.body.tag.id].sort());
      for (const t of res.body.tags) expect(t).not.toHaveProperty('tag_id');
    });
  });

  // ============================================
  // GET /api/rooms/:id/media — メディアギャラリー
  // ============================================
  describe('GET /api/rooms/:id/media/gallery', () => {
    it('should return media files in the room', async () => {
      // Insert media message directly
      const pool = getTestPool();
      const msgRes = await pool.query(
        `INSERT INTO messages (room_id, sender_id, content, type)
         VALUES ($1, $2, '', 'image') RETURNING id`,
        [roomId, user1.user.id]
      );
      await pool.query(
        `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, thumbnail_path)
         VALUES ($1, 'images/test.jpg', 'test.jpg', 'image/jpeg', 12345, 'thumbnails/test.jpg')`,
        [msgRes.rows[0].id]
      );

      const res = await request(app)
        .get(`/api/rooms/${roomId}/media/gallery`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.media.length).toBe(1);
      expect(res.body.media[0].file_name).toBe('test.jpg');
    });

    it('should filter by tag', async () => {
      const pool = getTestPool();

      // Create 2 media messages
      const msg1 = await pool.query(
        `INSERT INTO messages (room_id, sender_id, content, type)
         VALUES ($1, $2, '', 'image') RETURNING id`,
        [roomId, user1.user.id]
      );
      await pool.query(
        `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size)
         VALUES ($1, 'images/a.jpg', 'a.jpg', 'image/jpeg', 100)`,
        [msg1.rows[0].id]
      );

      const msg2 = await pool.query(
        `INSERT INTO messages (room_id, sender_id, content, type)
         VALUES ($1, $2, '', 'image') RETURNING id`,
        [roomId, user1.user.id]
      );
      await pool.query(
        `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size)
         VALUES ($1, 'images/b.jpg', 'b.jpg', 'image/jpeg', 200)`,
        [msg2.rows[0].id]
      );

      // Tag only the first message
      const tagRes = await request(app)
        .post(`/api/rooms/${roomId}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ name: '合宿' });

      await request(app)
        .post(`/api/messages/${msg1.rows[0].id}/tags`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ tag_id: tagRes.body.tag.id });

      // Filter by tag
      const res = await request(app)
        .get(`/api/rooms/${roomId}/media/gallery?tag=${tagRes.body.tag.id}`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.media.length).toBe(1);
      expect(res.body.media[0].file_name).toBe('a.jpg');
    });

    it('should support pagination', async () => {
      const pool = getTestPool();

      // Create 3 media messages
      for (let i = 0; i < 3; i++) {
        const msg = await pool.query(
          `INSERT INTO messages (room_id, sender_id, content, type)
           VALUES ($1, $2, '', 'image') RETURNING id`,
          [roomId, user1.user.id]
        );
        await pool.query(
          `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size)
           VALUES ($1, $2, $3, 'image/jpeg', 100)`,
          [msg.rows[0].id, `images/${i}.jpg`, `${i}.jpg`]
        );
      }

      const res = await request(app)
        .get(`/api/rooms/${roomId}/media/gallery?limit=2`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.media.length).toBe(2);
      expect(res.body.has_more).toBe(true);
    });
  });
});
