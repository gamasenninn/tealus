/**
 * モニター画面の socket は「出してよい部屋」だけに入る (docs/19 §4.3、#693、2026-12-17)
 *
 * ★ 管理者の socket は接続で全部屋に入る (管理画面の見張り)。モニターの画面 (auth.monitor = true) は管理者でも全部屋に入れず、
 *   メンバーの部屋のうち 1 対 1 でも出さないでもない部屋だけに入れる。画面からの room:join は受けない。
 * ★ docs/19 §8 ① の終わりの印: 管理者の口座で、入っていない部屋・1 対 1・出さない部屋が socket に届かない。
 */
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { settle } from '../helpers/socket.mts';
import { app, server as appServer } from '../../src/app.mts';

describe('Socket.IO — モニターの socket は出してよい部屋だけ (#693)', () => {
  let port: number;
  const clients: ClientSocket[] = [];
  type U = { id: string; token: string };
  let admin: U, other: U, third: U;
  let shown: string, hidden: string, direct: string, outside: string;

  const connect = (token: string, monitor: boolean) => new Promise<ClientSocket>((resolve, reject) => {
    const s = Client(`http://localhost:${port}`, { auth: monitor ? { token, monitor: true } : { token }, transports: ['websocket'] });
    s.on('connect', () => { clients.push(s); setTimeout(() => resolve(s), 300); });
    s.on('connect_error', reject);
  });
  const got = (s: ClientSocket) => {
    const rooms = new Set<string>();
    s.on('message:new', (m: { room_id: string }) => rooms.add(m.room_id));
    return rooms;
  };
  const say = async (token: string, roomId: string) => {
    const s = await connect(token, false);
    s.emit('room:join', roomId);
    await settle(150);
    s.emit('message:send', { room_id: roomId, content: `to ${roomId}` });
  };
  const room = async (type: 'group' | 'direct', name: string | null, members: string[], hide = false) => {
    const p = getTestPool();
    const { rows: [r] } = await p.query<{ id: string }>(
      'INSERT INTO rooms (type, name, created_by, hide_from_monitor) VALUES ($1, $2, $3, $4) RETURNING id', [type, name, members[0], hide]);
    for (const [i, u] of members.entries()) await p.query('INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, $3)', [r.id, u, i === 0 ? 'admin' : 'member']);
    return r.id;
  };

  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => { appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; resolve(); }); });
  });
  afterAll(async () => { appServer.close(); await closeTestDb(); });
  afterEach(() => { while (clients.length) clients.pop()!.close(); });

  beforeEach(async () => {
    await cleanTestDb();
    const a = await createTestUser({ login_id: 'EMP911', display_name: '管理者' });
    const b = await createTestUser({ login_id: 'EMP912', display_name: 'ほかの人' });
    const c = await createTestUser({ login_id: 'EMP913', display_name: '3 人目' });
    admin = { id: a.user.id, token: a.token }; other = { id: b.user.id, token: b.token }; third = { id: c.user.id, token: c.token };
    await getTestPool().query(`UPDATE users SET role = 'admin' WHERE id = $1`, [admin.id]);
    shown = await room('group', '見せる部屋', [admin.id, other.id]);
    hidden = await room('group', '出さない部屋', [admin.id, other.id], true);
    direct = await room('direct', null, [admin.id, other.id]);
    outside = await room('group', '入っていない部屋', [other.id]);
  });

  it('★ 管理者のモニターの socket には、見せる部屋の投稿だけが届く (出さない・1 対 1・入っていない部屋は届かない)', async () => {
    const mon = got(await connect(admin.token, true));
    for (const r of [shown, hidden, direct, outside]) await say(other.token, r);
    await settle(500);
    expect([...mon]).toEqual([shown]);
  });

  it('★ モニターの socket からの room:join は受けない (見せる部屋には届く = 対照)', async () => {
    const s = await connect(admin.token, true);
    const mon = got(s);
    for (const r of [hidden, direct]) s.emit('room:join', r);
    await settle(200);
    for (const r of [hidden, direct, shown]) await say(other.token, r);
    await settle(500);
    expect([...mon]).toEqual([shown]);
  });

  it('★ 部屋から外されたら、モニターの socket にも届かなくなり、画面に「部屋が変わった」が届く', async () => {
    const s = await connect(other.token, true);
    const mon = got(s);
    let changed = 0;
    s.on('monitor:rooms-changed', () => { changed++; });
    const del = await request(app).delete(`/api/rooms/${shown}/members/${other.id}`).set('Authorization', `Bearer ${admin.token}`);
    expect(del.status).toBeLessThan(300);
    await settle(300);
    mon.clear();   // 「退会させました」の知らせは抜ける前に部屋へ出る (チャットと同じ)。そのあとの投稿を見る
    await say(admin.token, shown);
    await settle(400);
    expect([...mon]).toEqual([]);
    expect(changed).toBeGreaterThan(0);
  });

  it('★ 「出さない」の切り替えと部屋に入ったときに、画面に「部屋が変わった」が届く (一覧を取り直させる)', async () => {
    const s = await connect(admin.token, true);
    let changed = 0;
    s.on('monitor:rooms-changed', () => { changed++; });
    await request(app).put(`/api/rooms/${shown}`).set('Authorization', `Bearer ${admin.token}`).send({ hide_from_monitor: true });
    await settle(300);
    expect(changed).toBe(1);
    await request(app).put(`/api/rooms/${shown}`).set('Authorization', `Bearer ${admin.token}`).send({ hide_from_monitor: false });
    await settle(300);
    expect(changed).toBe(2);
    // 出入りの変わらない切り替え (名前だけ) では知らせない
    await request(app).put(`/api/rooms/${shown}`).set('Authorization', `Bearer ${admin.token}`).send({ name: '名前を変えた' });
    await settle(300);
    expect(changed).toBe(2);
  });

  it('管理者のふつうの socket は今までどおり全部屋に届く (管理画面の見張り)', async () => {
    const plain = got(await connect(admin.token, false));
    for (const r of [shown, hidden, direct, outside]) await say(other.token, r);
    await settle(500);
    expect(new Set(plain)).toEqual(new Set([shown, hidden, direct, outside]));
  });

  it('★ 「出さない」にしたら、つないだままのモニターの socket もその部屋から出る。戻したら入る', async () => {
    const mon = got(await connect(admin.token, true));
    const put = (v: boolean) => request(app).put(`/api/rooms/${shown}`).set('Authorization', `Bearer ${admin.token}`).send({ hide_from_monitor: v });
    expect((await put(true)).status).toBe(200);
    await settle(300);
    await say(other.token, shown);
    await settle(400);
    expect([...mon]).toEqual([]);
    expect((await put(false)).status).toBe(200);
    await settle(300);
    await say(other.token, shown);
    await settle(400);
    expect([...mon]).toEqual([shown]);
  });

  it('★ あとから入った部屋: グループならモニターの socket も入る・1 対 1 なら入らない', async () => {
    const mon = got(await connect(third.token, true));
    // 3 人目をグループに足す (部屋の管理者 = admin が足す)
    expect((await request(app).post(`/api/rooms/${shown}/members`).set('Authorization', `Bearer ${admin.token}`).send({ user_id: third.id })).status).toBeLessThan(300);
    // 3 人目との 1 対 1 を作る
    const dm = await request(app).post('/api/rooms/direct').set('Authorization', `Bearer ${other.token}`).send({ partner_id: third.id });
    expect(dm.status).toBeLessThan(300);
    await settle(400);
    await say(other.token, shown);
    await say(other.token, dm.body.room.id);
    await settle(500);
    expect([...mon]).toEqual([shown]);
  });
});
