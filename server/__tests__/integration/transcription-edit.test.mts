import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool, waitTranscriptionSettled } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { insertTranscriptionVersion } from '../../src/services/transcriptionVersions.mts';

const fixturesDir = path.join(import.meta.dirname, '../fixtures');

function ensureVoiceFixture() {
  const voicePath = path.join(fixturesDir, 'test.webm');
  if (!fs.existsSync(voicePath)) {
    fs.writeFileSync(voicePath, Buffer.alloc(1024, 0));
  }
  return voicePath;
}

describe('Transcription Edit API', () => {
  type TestUser = Awaited<ReturnType<typeof createTestUser>>;
  let user1: TestUser, user2: TestUser, roomId: string, messageId: string, voicePath: string;

  beforeAll(async () => {
    await setupTestDb();
    voicePath = ensureVoiceFixture();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  beforeEach(async () => {
    await cleanTestDb();
    user1 = await createTestUser({ login_id: 'EMP001', display_name: '田中太郎' });
    user2 = await createTestUser({ login_id: 'EMP002', display_name: '鈴木花子' });

    const roomRes = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ name: 'テストルーム', member_ids: [user2.user.id] });
    roomId = roomRes.body.room.id;

    // Create voice message
    const uploadRes = await request(app)
      .post(`/api/rooms/${roomId}/voice`)
      .set('Authorization', `Bearer ${user1.token}`)
      .attach('voice', voicePath);
    messageId = uploadRes.body.message.id;

    // 裏の文字起こしが書き終わるまで待ってから完了を模す (固定時間の待ちは、遅れた場合に上書きされる)
    await waitTranscriptionSettled(messageId);
    const pool = getTestPool();
    await pool.query(
      `UPDATE voice_transcriptions SET status = 'done', raw_text = '元のテキスト', formatted_text = '整形済みテキスト' WHERE message_id = $1`,
      [messageId]
    );
  });

  // ============================================
  // PUT /api/messages/:id/transcription
  // ============================================
  describe('PUT /api/messages/:id/transcription', () => {
    it('should edit transcription text', async () => {
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '編集後のテキスト' });

      expect(res.status).toBe(200);
      expect(res.body.transcription.formatted_text).toBe('編集後のテキスト');
      expect(res.body.transcription.version).toBe(2);
    });

    it('★ 最新の版と同じ文なら版を積まない (無変更の保存で「人が直した」印を作らない)', async () => {
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '  整形済みテキスト  ' });

      expect(res.status).toBe(200);
      expect(res.body.transcription.version).toBe(1);
      expect(res.body.transcription.formatted_text).toBe('整形済みテキスト');
      const pool = getTestPool();
      const rows = await pool.query('SELECT version, edited_by FROM voice_transcriptions WHERE message_id = $1', [messageId]);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0].edited_by).toBeNull();
    });

    it('should reject edit by non-sender', async () => {
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user2.token}`)
        .send({ text: '不正な編集' });

      expect(res.status).toBe(403);
    });

    it('should reject without auth', async () => {
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .send({ text: 'test' });

      expect(res.status).toBe(401);
    });

    it('should reject empty text', async () => {
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '' });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // GET /api/messages/:id/transcription/history
  // ============================================
  describe('GET /api/messages/:id/transcription/history', () => {
    it('should return edit history', async () => {
      // Edit twice
      await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '編集v2' });

      await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '編集v3' });

      const res = await request(app)
        .get(`/api/messages/${messageId}/transcription/history`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(200);
      expect(res.body.history.length).toBe(3); // v1(original) + v2 + v3
      expect(res.body.history[0].version).toBe(3); // newest first
      expect(res.body.history[2].version).toBe(1);
    });

    it('should reject non-member', async () => {
      const user3 = await createTestUser({ login_id: 'EMP003', display_name: '佐藤次郎' });
      const res = await request(app)
        .get(`/api/messages/${messageId}/transcription/history`)
        .set('Authorization', `Bearer ${user3.token}`);

      expect(res.status).toBe(process.env.RLS_CONTEXT === '1' ? 404 : 403);   // #673 決めごと 2: RLS を効かせると「無い (404)」
    });
  });

  // ============================================
  // POST /api/messages/:id/transcription/retranscribe (#216)
  // ============================================
  describe('POST /api/messages/:id/transcription/retranscribe', () => {
    it('should create new pending version (status 202) and increment version', async () => {
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(202);
      expect(res.body.message_id).toBe(messageId);
      expect(res.body.version).toBe(2);
      expect(res.body.status).toBe('pending');

      // Verify DB state
      const pool = getTestPool();
      const result = await pool.query(
        'SELECT version, status, edited_by FROM voice_transcriptions WHERE message_id = $1 ORDER BY version DESC LIMIT 1',
        [messageId]
      );
      expect(result.rows[0].version).toBe(2);
      expect(result.rows[0].edited_by).toBe(user1.user.id);
    });

    it('should preserve previous version', async () => {
      await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);

      const pool = getTestPool();
      const result = await pool.query(
        'SELECT version, formatted_text FROM voice_transcriptions WHERE message_id = $1 ORDER BY version ASC',
        [messageId]
      );
      expect(result.rows.length).toBe(2);
      expect(result.rows[0].version).toBe(1);
      expect(result.rows[0].formatted_text).toBe('整形済みテキスト'); // v1 preserved
      expect(result.rows[1].version).toBe(2);
    });

    it('★ 最新の版がまだ文字起こし中なら 409 (同じ音声に何本も並べない。改善ループ 160)', async () => {
      const pool = getTestPool();
      await pool.query(`UPDATE voice_transcriptions SET status = 'transcribing' WHERE message_id = $1`, [messageId]);
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(res.status).toBe(409);
      const n = (await pool.query('SELECT count(*)::int n FROM voice_transcriptions WHERE message_id = $1', [messageId])).rows[0].n;
      expect(n).toBe(1);
    });

    it('★ 同時に 2 回積もうとしても、積む版は 1 つ (確かめは版を積むのと同じトランザクションの中。改善ループ 162)', async () => {
      // ★ 画面の口を 2 回叩く形にすると、裏の文字起こしが (鍵の無い CI では) すぐ error に倒れ、2 回目の確かめを素通りする。
      //   積む関数を直に 2 本並べて、行の鍵だけで 1 本に絞れることを見る
      const add = () => insertTranscriptionVersion(messageId, { status: 'pending', editedBy: user1.user.id }, { refuseIfBusy: true });
      const [a, b] = await Promise.all([add(), add()]);
      expect([a, b].filter((x) => x === null)).toHaveLength(1);
      const n = (await getTestPool().query('SELECT count(*)::int n FROM voice_transcriptions WHERE message_id = $1', [messageId])).rows[0].n;
      expect(n).toBe(2);
    });

    it('★ 途中のまま 10 分以上たった版は止まったとみなし、やり直せる (やり直しは失敗から戻るための口)', async () => {
      const pool = getTestPool();
      await pool.query(`UPDATE voice_transcriptions SET status = 'pending', created_at = now() - interval '11 minutes' WHERE message_id = $1`, [messageId]);
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(res.status).toBe(202);
    });

    it('should reject retranscribe by non-sender (when allow_member_transcription_edit=false)', async () => {
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user2.token}`);

      expect(res.status).toBe(403);
    });

    it('should allow retranscribe by other member when allow_member_transcription_edit=true', async () => {
      const pool = getTestPool();
      await pool.query(
        'UPDATE rooms SET allow_member_transcription_edit = true WHERE id = $1',
        [roomId]
      );

      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user2.token}`);

      expect(res.status).toBe(202);
      expect(res.body.version).toBe(2);
    });

    it('should reject retranscribe of non-existent message', async () => {
      const res = await request(app)
        .post(`/api/messages/00000000-0000-0000-0000-000000000000/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);

      expect(res.status).toBe(404);
    });

    it('should reject without auth', async () => {
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`);

      expect(res.status).toBe(401);
    });
  });

  // ============================================
  // ★ 部屋を抜けた送り手 (2026-10-02、利用者判断)
  //   以前は送り手本人なら部屋のメンバーかを見ずに、手直し・やり直しができた (履歴は読めないのに)。
  //   文字の投稿の編集 (requireMember) と揃えて、今のメンバーだけにする。本番で抜けた後の手直しは 0 件だった
  // ============================================
  describe('★ 部屋を抜けた送り手', () => {
    const versions = async () => (await getTestPool().query<{ n: number }>(
      'SELECT count(*)::int n FROM voice_transcriptions WHERE message_id = $1', [messageId])).rows[0].n;
    beforeEach(async () => {
      await getTestPool().query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, user1.user.id]);
    });

    it('手直しは 403 で、版は増えない', async () => {
      const before = await versions();
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '抜けた後の手直し' });
      expect(res.status).toBe(403);
      expect(await versions()).toBe(before);
    });

    it('やり直しは 403 で、版は増えない', async () => {
      const before = await versions();
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(res.status).toBe(403);
      expect(await versions()).toBe(before);
    });
  });
  // ============================================
  // ★ #522 消した音声 (2026-10-08 UI 試験)
  //   消しても文字起こしの手直し・やり直し (費用がかかる)・履歴が通っていた。
  //   履歴は部屋のメンバーなら誰でも読めるので、消した中身を読む口にもなっていた
  // ============================================
  describe('★ #522 消した音声', () => {
    const versions = async () => (await getTestPool().query<{ n: number }>(
      'SELECT count(*)::int n FROM voice_transcriptions WHERE message_id = $1', [messageId])).rows[0].n;
    beforeEach(async () => {
      const del = await request(app)
        .delete(`/api/rooms/${roomId}/messages/${messageId}`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(del.status).toBe(200);
    });

    it('手直しは 404 で、版は増えない', async () => {
      const before = await versions();
      const res = await request(app)
        .put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user1.token}`)
        .send({ text: '消した後の手直し' });
      expect(res.status).toBe(404);
      expect(await versions()).toBe(before);
    });

    it('やり直しは 404 で、版は増えない', async () => {
      const before = await versions();
      const res = await request(app)
        .post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(res.status).toBe(404);
      expect(await versions()).toBe(before);
    });

    it('履歴は 404 (送り手も、他のメンバーも)', async () => {
      for (const u of [user1, user2]) {
        const res = await request(app)
          .get(`/api/messages/${messageId}/transcription/history`)
          .set('Authorization', `Bearer ${u.token}`);
        expect(res.status).toBe(404);
      }
    });

    it('部屋の一覧には、ファイルも文字起こしも付けない', async () => {
      const res = await request(app)
        .get(`/api/rooms/${roomId}/messages`)
        .set('Authorization', `Bearer ${user2.token}`);
      const m = res.body.messages.find((x: { id: string }) => x.id === messageId);
      expect(m.is_deleted).toBe(true);
      expect(m.media).toEqual([]);
      expect(m.transcription ?? null).toBeNull();
    });

    it('消していない音声には、今までどおりファイルと文字起こしが付く', async () => {
      const up = await request(app)
        .post(`/api/rooms/${roomId}/voice`)
        .set('Authorization', `Bearer ${user1.token}`)
        .attach('voice', voicePath);
      const liveId = up.body.message.id;
      await waitTranscriptionSettled(liveId);
      const res = await request(app)
        .get(`/api/rooms/${roomId}/messages`)
        .set('Authorization', `Bearer ${user2.token}`);
      const m = res.body.messages.find((x: { id: string }) => x.id === liveId);
      expect(m.media.length).toBe(1);
      expect(m.transcription).toBeTruthy();
    });
  });

  // ★ 2026-10-24 小野さん判断 (B-12 案 2): 機械 (is_bot) が送った音声は、部屋の設定によらずメンバーなら直せる。
  //   機械の音声 (トランシーバー履歴・通話履歴) は送り手が機械なので、設定がオフだと誰も直せなかった。人の音声は今までどおり
  describe('機械が送った音声の文字起こし', () => {
    it('★ 送り手が機械なら、設定がオフでもメンバーは直せる', async () => {
      await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [user1.user.id]);
      const res = await request(app).put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user2.token}`).send({ text: '無線を聞き直して直した' });
      expect(res.status).toBe(200);
    });

    it('★ ただしゲストは、機械の音声でも直せない (設定がオフのとき。セキュリティチェックループの L)', async () => {
      await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [user1.user.id]);
      await getTestPool().query("UPDATE users SET role = 'guest' WHERE id = $1", [user2.user.id]);
      const res = await request(app).put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user2.token}`).send({ text: 'ゲストが直そうとした' });
      expect(res.status).toBe(403);
      const re = await request(app).post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user2.token}`).send({});
      expect(re.status).toBe(403);
    });

    // ★ 2026-10-27 小野さん判断 (昨日の L の続き): L は設定がオフの部屋だけで、オンの部屋ではゲストが誰の分でも直せた
    it('★★ 設定がオンでも、ゲストは他の人の音声を直せない (人の音声・機械の音声とも)。メンバーは今までどおり', async () => {
      await getTestPool().query('UPDATE rooms SET allow_member_transcription_edit = true WHERE id = $1', [roomId]);
      await getTestPool().query("UPDATE users SET role = 'guest' WHERE id = $1", [user2.user.id]);
      const put = () => request(app).put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user2.token}`).send({ text: 'ゲストが直そうとした' });
      expect((await put()).status).toBe(403);
      const re = await request(app).post(`/api/messages/${messageId}/transcription/retranscribe`)
        .set('Authorization', `Bearer ${user2.token}`).send({});
      expect(re.status).toBe(403);
      await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [user1.user.id]);
      expect((await put()).status).toBe(403);
      await getTestPool().query("UPDATE users SET role = 'user' WHERE id = $1", [user2.user.id]);
      expect((await put()).status).toBe(200);
    });

    it('人が送った音声は、設定がオフなら今までどおり送り手だけ', async () => {
      const res = await request(app).put(`/api/messages/${messageId}/transcription`)
        .set('Authorization', `Bearer ${user2.token}`).send({ text: '他人が直そうとした' });
      expect(res.status).toBe(403);
    });

    it('部屋の情報のメンバーに is_bot が載る (画面が編集ボタンを出すかの判断に使う)', async () => {
      await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [user1.user.id]);
      const res = await request(app).get(`/api/rooms/${roomId}`).set('Authorization', `Bearer ${user2.token}`);
      const m = res.body.members.find((x: { user_id: string }) => x.user_id === user1.user.id);
      expect(m.is_bot).toBe(true);
    });
  });
});

