/**
 * タスクの共有 (docs/16 §7.1、2026-11-30 利用者と決めた)。
 * ★ タスクごとに共有・グループはタスクの部屋・他人のは見るだけ・印を付けるのは持ち主だけ (AI は付けない)
 * ★ 済んだ共有タスクは 7 日まで出す (§8-8 の 2)。部屋にいる AI の班は、その部屋の共有タスクを読める (§8-8 の 3)
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type T = Awaited<ReturnType<typeof createTestUser>>;
const H = 'X-Tealus-Requester';

describe('タスクの共有 (docs/16 §7.1)', () => {
  let me: T, other: T, outsider: T, bot: T, bot2: T, roomShared: string, roomPrivate: string, msgPrivate: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    const pool = getTestPool();
    me = await createTestUser({ login_id: 'EMP6621', display_name: '持ち主' });
    other = await createTestUser({ login_id: 'EMP6622', display_name: '同じ部屋の人' });
    outsider = await createTestUser({ login_id: 'EMP6623', display_name: '部屋の外の人' });
    bot = await createTestUser({ login_id: 'BOT662', display_name: 'アシスタント' });
    bot2 = await createTestUser({ login_id: 'BOT663', display_name: '別の班' });
    await pool.query('UPDATE users SET is_bot = true WHERE id = ANY($1::uuid[])', [[bot.user.id, bot2.user.id]]);
    roomShared = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${me.token}`)
      .send({ name: '班の部屋', member_ids: [other.user.id, bot.user.id] })).body.room.id;
    roomPrivate = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${me.token}`)
      .send({ name: '私だけの部屋', member_ids: [bot.user.id] })).body.room.id;
    msgPrivate = (await pool.query(`INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, '内緒の話', 'text') RETURNING id`, [roomPrivate, me.user.id])).rows[0].id;
  });

  const as = (u: T) => ({
    get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${u.token}`),
    post: (url: string, body: object) => request(app).post(url).set('Authorization', `Bearer ${u.token}`).send(body),
    patch: (url: string, body: object) => request(app).patch(url).set('Authorization', `Bearer ${u.token}`).send(body),
  });
  const asBot = (b: T, requester?: string) => {
    const h = (r: request.Test) => (requester ? r.set(H, requester) : r).set('Authorization', `Bearer ${b.token}`);
    return {
      get: (url: string) => h(request(app).get(url)),
      post: (url: string, body: object) => h(request(app).post(url)).send(body),
      patch: (url: string, body: object) => h(request(app).patch(url)).send(body),
    };
  };
  const addShared = async (title = '見積りを出す', extra: object = {}) => {
    const t = (await as(me).post('/api/tasks', { title, room_id: roomShared, ...extra })).body.task;
    const r = await as(me).patch(`/api/tasks/${t.id}`, { shared: true });
    expect(r.status).toBe(200);
    return r.body.task;
  };

  describe('本人の口', () => {
    it('既定は共有しない。持ち主が印を付けると、同じ部屋の人に持ち主の名前つきで見える', async () => {
      const t = (await as(me).post('/api/tasks', { title: '見積りを出す', room_id: roomShared })).body.task;
      expect(t.shared).toBe(false);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(0);

      const s = await addShared('請求を出す');
      expect(s.shared).toBe(true);
      const list = await as(other).get('/api/tasks/shared');
      expect(list.status).toBe(200);
      expect(list.body.tasks).toHaveLength(1);
      expect(list.body.tasks[0]).toEqual(expect.objectContaining({
        title: '請求を出す', owner_name: '持ち主', room_id: roomShared, room_name: '班の部屋', status: 'open',
      }));
    });

    it('部屋の外の人には見えない。持ち主自身の共有されたものにも出ない (自分の一覧にある)', async () => {
      await addShared();
      expect((await as(outsider).get('/api/tasks/shared')).body.tasks).toHaveLength(0);
      expect((await as(me).get('/api/tasks/shared')).body.tasks).toHaveLength(0);
    });

    it('他人の共有タスクは見るだけ (済みにできない・直せない)', async () => {
      const s = await addShared();
      expect((await as(other).patch(`/api/tasks/${s.id}`, { status: 'done' })).status).toBe(404);
      expect((await as(other).patch(`/api/tasks/${s.number}`, { shared: false })).status).toBe(404);
    });

    it('部屋の付いていないタスクは共有できない (400)。共有のまま部屋を外すと共有も外れる', async () => {
      const t = (await as(me).post('/api/tasks', { title: '部屋なし' })).body.task;
      expect((await as(me).patch(`/api/tasks/${t.id}`, { shared: true })).status).toBe(400);
      const s = await addShared();
      const r = await as(me).patch(`/api/tasks/${s.id}`, { room_id: null });
      expect(r.status).toBe(200);
      expect(r.body.task.shared).toBe(false);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(0);
    });

    it('shared は true / false だけ (400)', async () => {
      const t = (await as(me).post('/api/tasks', { title: 'x', room_id: roomShared })).body.task;
      expect((await as(me).patch(`/api/tasks/${t.id}`, { shared: 'yes' })).status).toBe(400);
    });

    it('済んだものは 7 日まで出し、それより前に済んだものは出さない', async () => {
      const s = await addShared();
      await as(me).patch(`/api/tasks/${s.id}`, { status: 'done' });
      const list = (await as(other).get('/api/tasks/shared')).body.tasks;
      expect(list).toHaveLength(1);
      expect(list[0].status).toBe('done');
      await getTestPool().query(`UPDATE tasks SET done_at = now() - interval '8 days' WHERE id = $1`, [s.id]);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(0);
    });

    it('部屋を抜けた人からは消える。持ち主が抜けた部屋の共有も出さない', async () => {
      const s = await addShared();
      const pool = getTestPool();
      await pool.query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomShared, other.user.id]);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(0);
      await pool.query('INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)', [roomShared, other.user.id]);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(1);
      await pool.query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomShared, me.user.id]);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(0);
      expect(s.id).toBeTruthy();
    });

    it('元の投稿が見る人の入っていない部屋なら、元の会話の部屋を出さない (部屋の名前を漏らさない)', async () => {
      await addShared('元つき', { source_message_ids: [msgPrivate] });
      const t = (await as(other).get('/api/tasks/shared')).body.tasks[0];
      expect(t.source_room_id).toBeNull();
      expect(t.source_room_name).toBeNull();
    });

    // ★ リファクタリングループ 1 (11-30): 1 対 1 の部屋の名前は「相手」= 見る人から見た持ち主。
    //   持ち主から見た相手 (= 見る人自身) を出していた
    it('1 対 1 の部屋の共有は、部屋の名前が持ち主の名前 (見る人自身の名前ではない)', async () => {
      const dm = (await as(me).post('/api/rooms/direct', { partner_id: other.user.id })).body.room.id;
      const t = (await as(me).post('/api/tasks', { title: '二人の話', room_id: dm })).body.task;
      expect((await as(me).patch(`/api/tasks/${t.id}`, { shared: true })).status).toBe(200);
      const list = (await as(other).get('/api/tasks/shared')).body.tasks;
      expect(list).toHaveLength(1);
      expect(list[0].room_name).toBe('持ち主');
    });

    it('部屋が消えて共有の印だけ残ったタスクに部屋を付けても、新しい部屋へは共有しない', async () => {
      const s = await addShared();
      await getTestPool().query('DELETE FROM rooms WHERE id = $1', [roomShared]);
      const r = await as(me).patch(`/api/tasks/${s.id}`, { room_id: roomPrivate });
      expect(r.status).toBe(200);
      expect(r.body.task.shared).toBe(false);
    });

    it('AI の口: AI と頼んだ人の 1 対 1 の部屋の共有にも部屋の名前が出る', async () => {
      const dm = (await as(me).post('/api/rooms/direct', { partner_id: bot.user.id })).body.room.id;
      const t = (await as(me).post('/api/tasks', { title: 'AI との話', room_id: dm, shared: true })).body.task;
      expect(t.shared).toBe(true);
      const list = (await asBot(bot, me.user.id).get(`/api/bot/tasks/shared?room_id=${dm}`)).body.tasks;
      expect(list).toHaveLength(1);
      expect(list[0].room_name).toBeTruthy();
    });

    it('足すときに共有の印を付けられる (部屋なしは 400)。以前は黙って捨てていた', async () => {
      const t = await as(me).post('/api/tasks', { title: '最初から共有', room_id: roomShared, shared: true });
      expect(t.status).toBe(201);
      expect(t.body.task.shared).toBe(true);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(1);
      expect((await as(me).post('/api/tasks', { title: '部屋なし', shared: true })).status).toBe(400);
    });

    it('部屋で絞れる', async () => {
      await addShared();
      expect((await as(other).get(`/api/tasks/shared?room_id=${roomShared}`)).body.tasks).toHaveLength(1);
      expect((await as(other).get(`/api/tasks/shared?room_id=${roomPrivate}`)).body.tasks).toHaveLength(0);
      expect((await as(other).get('/api/tasks/shared?room_id=abc')).status).toBe(400);
    });
  });

  describe('AI の口', () => {
    it('AI は共有の印を付けない・外さない (400)。足すときも付けられない', async () => {
      const t = (await as(me).post('/api/tasks', { title: 'x', room_id: roomShared })).body.task;
      expect((await asBot(bot, me.user.id).patch(`/api/bot/tasks/${t.id}`, { shared: true })).status).toBe(400);
      expect((await asBot(bot, me.user.id).post('/api/bot/tasks', { title: 'y', room_id: roomShared, shared: true })).status).toBe(400);
    });

    // ★ リファクタリングループ 1: 部屋を変えると共有が別の部屋へ移る・部屋を外すと共有が外れる = AI が共有を動かせた
    it('共有中のタスクの部屋を AI は変えられない (400)。共有していなければ変えられる', async () => {
      const s = await addShared();
      expect((await asBot(bot, me.user.id).patch(`/api/bot/tasks/${s.id}`, { room_id: roomPrivate })).status).toBe(400);
      expect((await asBot(bot, me.user.id).patch(`/api/bot/tasks/${s.id}`, { room_id: null })).status).toBe(400);
      // 同じ部屋を渡すのは変えていないので通す
      expect((await asBot(bot, me.user.id).patch(`/api/bot/tasks/${s.id}`, { room_id: roomShared, note: 'a' })).status).toBe(200);
      expect((await as(other).get('/api/tasks/shared')).body.tasks).toHaveLength(1);
      const t = (await as(me).post('/api/tasks', { title: '共有なし', room_id: roomShared })).body.task;
      expect((await asBot(bot, me.user.id).patch(`/api/bot/tasks/${t.id}`, { room_id: roomPrivate })).status).toBe(200);
    });

    it('部屋にいる AI は、その部屋の共有タスクを読める (持ち主の共有も含む)', async () => {
      await addShared();
      await as(me).post('/api/tasks', { title: '共有していない', room_id: roomShared });
      const r = await asBot(bot, other.user.id).get(`/api/bot/tasks/shared?room_id=${roomShared}`);
      expect(r.status).toBe(200);
      expect(r.body.tasks.map((t: { title: string }) => t.title)).toEqual(['見積りを出す']);
      // 持ち主に頼まれたときも、部屋の共有として持ち主のものも返す
      expect((await asBot(bot, me.user.id).get(`/api/bot/tasks/shared?room_id=${roomShared}`)).body.tasks).toHaveLength(1);
    });

    it('部屋の指定が要る (400)。AI か頼んだ人が部屋にいなければ 403', async () => {
      await addShared();
      expect((await asBot(bot, other.user.id).get('/api/bot/tasks/shared')).status).toBe(400);
      expect((await asBot(bot2, other.user.id).get(`/api/bot/tasks/shared?room_id=${roomShared}`)).status).toBe(403);
      expect((await asBot(bot, outsider.user.id).get(`/api/bot/tasks/shared?room_id=${roomShared}`)).status).toBe(403);
    });

    it('人の口座はこの口を使えない (403)', async () => {
      expect((await as(other).get(`/api/bot/tasks/shared?room_id=${roomShared}`).set(H, other.user.id)).status).toBe(403);
    });
  });
});
