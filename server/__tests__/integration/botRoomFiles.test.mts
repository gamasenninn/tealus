/**
 * ★ 12-20 LH 案 A (docs/18 §4.8、小野さん「作ってよいです」): 部屋の添付の一覧 (ギャラリーと同じ並び) を AI の口から読む。
 * GET /api/bot/rooms/:id/files — 動画・音声を除いた添付 (文書と画像) を新しい順に。中身 (base64) は返さない。
 * 中身は今ある GET /api/bot/messages/:id/media?index=N で取る (index は 1 投稿の中の順番、同じ並び)
 * ★ 頼んだ人の印があれば、その人が入っている部屋だけ (scopeByRoom)。外の AI の便では札のある部屋は 403
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type T = Awaited<ReturnType<typeof createTestUser>>;

describe('GET /api/bot/rooms/:id/files (部屋の添付の一覧)', () => {
  let bot: T, u: T, other: T, room: string, roomOther: string, roomNoBot: string, msg1: string, msg2: string;
  const H = 'X-Tealus-Requester';

  beforeAll(async () => {
    await setupTestDb();
    await cleanTestDb();
    const pool = getTestPool();
    await pool.query('ALTER TABLE rooms ADD COLUMN IF NOT EXISTS ai_local_only boolean NOT NULL DEFAULT false');
    bot = await createTestUser({ login_id: 'BOTRF1', display_name: 'アシスタント' });
    u = await createTestUser({ login_id: 'EMPRF1', display_name: '頼んだ人' });
    other = await createTestUser({ login_id: 'EMPRF2', display_name: '別の人' });
    await pool.query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    room = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${u.token}`).send({ name: '見積', member_ids: [bot.user.id] })).body.room.id;
    roomOther = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${other.token}`).send({ name: '別の部屋', member_ids: [bot.user.id] })).body.room.id;
    roomNoBot = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${u.token}`).send({ name: 'ボットなし', member_ids: [] })).body.room.id;
    msg1 = (await pool.query(`INSERT INTO messages (room_id, sender_id, content, type, created_at) VALUES ($1, $2, '', 'file', now() - interval '2 hours') RETURNING id`, [room, u.user.id])).rows[0].id;
    msg2 = (await pool.query(`INSERT INTO messages (room_id, sender_id, content, type, created_at) VALUES ($1, $2, '', 'file', now() - interval '1 hour') RETURNING id`, [room, u.user.id])).rows[0].id;
    const add = (m: string, name: string, mime: string, size: number, at: string) => pool.query(
      `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, created_at) VALUES ($1, $2, $3, $4, $5, now() - $6::interval)`,
      [m, `files/${name}`, name, mime, size, at]);
    await add(msg1, '売上.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1234, '2 hours');
    await add(msg2, '見積.pdf', 'application/pdf', 2000, '1 hour');
    await add(msg2, '写真.jpg', 'image/jpeg', 3000, '1 hour');
    await add(msg2, '会議.mp4', 'video/mp4', 9000, '1 hour');
    const del = (await pool.query(`INSERT INTO messages (room_id, sender_id, content, type, is_deleted) VALUES ($1, $2, '', 'file', true) RETURNING id`, [room, u.user.id])).rows[0].id;
    await add(del, '消した.csv', 'text/csv', 10, '0 hours');
    const mo = (await pool.query(`INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, '', 'file') RETURNING id`, [roomOther, other.user.id])).rows[0].id;
    await add(mo, '別.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 10, '0 hours');
  });
  afterAll(async () => { await closeTestDb(); });

  const asBot = (url: string, requester?: string) => {
    const r = request(app).get(url).set('Authorization', `Bearer ${bot.token}`);
    return requester ? r.set(H, requester) : r;
  };

  it('文書と画像を新しい順に、投稿の中の順番 (index) と送った人つきで返す。動画・音声・消した投稿は出さない。中身は返さない', async () => {
    const res = await asBot(`/api/bot/rooms/${room}/files`, u.user.id);
    expect(res.status).toBe(200);
    const files = res.body.files as Array<Record<string, unknown>>;
    expect(files.map((f) => f.file_name).sort()).toEqual(['写真.jpg', '売上.xlsx', '見積.pdf'].sort());
    expect(files[files.length - 1]).toMatchObject({ message_id: msg1, index: 0, file_name: '売上.xlsx', file_size: 1234, sender_display_name: '頼んだ人' });
    // index は GET /api/bot/messages/:id/media と同じ並び (created_at, id) の中での番号
    const inMsg2 = files.filter((f) => f.message_id === msg2).map((f) => f.index).sort();
    expect(inMsg2.length).toBe(2);
    expect(inMsg2.every((i) => typeof i === 'number' && (i as number) >= 0 && (i as number) <= 2)).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('data_base64');
    expect(JSON.stringify(res.body)).not.toContain('files/');   // 置き場の道は見せない
  });

  it('category=document は画像も外す', async () => {
    const res = await asBot(`/api/bot/rooms/${room}/files?category=document`, u.user.id);
    expect(res.body.files.map((f: { file_name: string }) => f.file_name).sort()).toEqual(['売上.xlsx', '見積.pdf'].sort());
  });

  it('limit で数を絞り、has_more を返す', async () => {
    const res = await asBot(`/api/bot/rooms/${room}/files?limit=1`, u.user.id);
    expect(res.body.files.length).toBe(1);
    expect(res.body.has_more).toBe(true);
  });

  it('★★ 頼んだ人が入っていない部屋は 403 (bot が入っていても)', async () => {
    expect((await asBot(`/api/bot/rooms/${roomOther}/files`, u.user.id)).status).toBe(403);
  });

  it('★ bot が入っていない部屋は 403', async () => {
    expect((await asBot(`/api/bot/rooms/${roomNoBot}/files`, u.user.id)).status).toBe(403);
  });

  it('★★ 外の AI の便では札のある部屋は 403・手元の AI の便は読める', async () => {
    await getTestPool().query('UPDATE rooms SET ai_local_only = true WHERE id = $1', [room]);
    try {
      expect((await asBot(`/api/bot/rooms/${room}/files`, u.user.id)).status).toBe(403);
      const local = await request(app).get(`/api/bot/rooms/${room}/files`).set('Authorization', `Bearer ${bot.token}`).set(H, u.user.id).set('X-Tealus-Local-Run', '1');
      expect(local.status).toBe(200);
    } finally {
      await getTestPool().query('UPDATE rooms SET ai_local_only = false WHERE id = $1', [room]);
    }
  });

  it('ID の形でない部屋は 400', async () => {
    expect((await asBot('/api/bot/rooms/not-a-uuid/files', u.user.id)).status).toBe(400);
  });
});
