/**
 * ★ 12-18 LH「外に出さない」の札 (docs/18 §4.9、小野さん「A でよい」)。
 * 外の AI (札の無い部屋の便) が頼んだ人の鍵で読むときは、札のある部屋を見せない。
 * 手元の AI の便 (中継が X-Tealus-Local-Run: 1 を付ける) と、頼んだ人の印が無い呼び出し (cc ブリッジ・LINE) は今までどおり
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

type T = Awaited<ReturnType<typeof createTestUser>>;

describe('札のある部屋は外の AI から読めない (LH)', () => {
  let bot: T, u: T, roomA: string, roomL: string, msgL: string;
  const H = 'X-Tealus-Requester';
  const LOCAL = 'X-Tealus-Local-Run';

  beforeAll(async () => {
    await setupTestDb();
    await cleanTestDb();
    const pool = getTestPool();
    // ★ 列の migration (058) は本番へ流す OK をもらってから置く。それまではテストの DB にだけ足す (IF NOT EXISTS なので 058 が入っても同じ)
    await pool.query('ALTER TABLE rooms ADD COLUMN IF NOT EXISTS ai_local_only boolean NOT NULL DEFAULT false');
    bot = await createTestUser({ login_id: 'BOTLH1', display_name: 'アシスタント' });
    u = await createTestUser({ login_id: 'EMPLH1', display_name: '依頼した人' });
    await pool.query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    roomA = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${u.token}`).send({ name: '雑談', member_ids: [bot.user.id] })).body.room.id;
    roomL = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${u.token}`).send({ name: '給与', member_ids: [bot.user.id] })).body.room.id;
    await pool.query('UPDATE rooms SET ai_local_only = true WHERE id = $1', [roomL]);
    await pool.query(`INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, '合言葉 みかん A', 'text')`, [roomA, u.user.id]);
    msgL = (await pool.query(`INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, '合言葉 みかん L', 'text') RETURNING id`, [roomL, u.user.id])).rows[0].id;
    const tagL = (await pool.query(`INSERT INTO tags (room_id, name) VALUES ($1, '給与のタグ') RETURNING id`, [roomL])).rows[0].id;
    await pool.query('INSERT INTO message_tags (message_id, tag_id) VALUES ($1, $2)', [msgL, tagL]);
  });
  afterAll(async () => { await closeTestDb(); });

  const asBot = (method: 'get' | 'post', url: string, opts: { requester?: string; local?: string } = {}) => {
    let r = request(app)[method](url).set('Authorization', `Bearer ${bot.token}`);
    if (opts.requester) r = r.set(H, opts.requester);
    if (opts.local) r = r.set(LOCAL, opts.local);
    return r;
  };

  it('★★ 外の AI の便: 札のある部屋の投稿・添付・編集の履歴は 403、札の無い部屋は読める', async () => {
    const o = { requester: u.user.id };
    expect((await asBot('get', `/api/bot/messages?room_id=${roomA}`, o)).status).toBe(200);
    expect((await asBot('get', `/api/bot/messages?room_id=${roomL}`, o)).status).toBe(403);
    expect((await asBot('get', `/api/bot/messages/${msgL}/edit-history`, o)).status).toBe(403);
    expect((await asBot('get', `/api/bot/messages/${msgL}/media`, o)).status).toBe(403);
  });

  it('★★ 外の AI の便: 検索・部屋の一覧・未読・タグに札のある部屋が出ない', async () => {
    const o = { requester: u.user.id };
    const found = (await asBot('get', `/api/bot/search?q=${encodeURIComponent('合言葉 みかん')}`, o)).body.results.map((r: { room_id: string }) => r.room_id);
    expect(found).toContain(roomA);
    expect(found).not.toContain(roomL);
    const rooms = (await asBot('get', '/api/bot/rooms', o)).body.rooms.map((r: { id: string }) => r.id);
    expect(rooms).toContain(roomA);
    expect(rooms).not.toContain(roomL);
    expect(JSON.stringify((await asBot('get', '/api/bot/unread', o)).body)).not.toContain(roomL);
    const tags = (await asBot('get', '/api/bot/tags', o)).body.tags.map((t: { name: string }) => t.name);
    expect(tags).not.toContain('給与のタグ');
  });

  it('手元の AI の便 (X-Tealus-Local-Run: 1) は札のある部屋も読める', async () => {
    const o = { requester: u.user.id, local: '1' };
    expect((await asBot('get', `/api/bot/messages?room_id=${roomL}`, o)).status).toBe(200);
    const found = (await asBot('get', `/api/bot/search?q=${encodeURIComponent('合言葉 みかん')}`, o)).body.results.map((r: { room_id: string }) => r.room_id);
    expect(found).toContain(roomL);
    const rooms = (await asBot('get', '/api/bot/rooms', o)).body.rooms.map((r: { id: string }) => r.id);
    expect(rooms).toContain(roomL);
  });

  it('頼んだ人の印が無い呼び出しは今までどおり (cc ブリッジ・LINE)', async () => {
    expect((await asBot('get', `/api/bot/messages?room_id=${roomL}`)).status).toBe(200);
  });

  it('X-Tealus-Local-Run が 1 以外なら 400 (黙って広げない)', async () => {
    expect((await asBot('get', `/api/bot/messages?room_id=${roomA}`, { requester: u.user.id, local: 'yes' })).status).toBe(400);
  });
});
