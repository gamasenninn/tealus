/**
 * 端から端の 1 本: ログイン → 部屋を作る → 投稿 → 別の人に届く → 未読 → 既読 → 送った人に「既読 1」が届く
 * (製品評価の再評価の 2、2026-12-03)
 *
 * ★ 個々の口のテストは多いが、「人がふつうに使う 1 回の流れ」を通しで確かめるものが無かった (再評価 A の指摘)。
 *   ここは本物の口だけを使う: ログインは POST /api/auth/login (鍵を作り置きしない)、投稿と既読は socket、一覧は HTTP。
 * ★ CI の server-test は RLS なし・ありの 2 通りで流れる。RLS ありで壊れるとき、多くは黙って 0 行になる (docs/17) ので、
 *   届いた・数が合った、を数で確かめる (エラーが出ないだけでは通さない)
 * ★ ブラウザの画面は通らない (画面の端から端は別の宿題)
 */
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { app, server as appServer } from '../../src/app.mts';

interface Ack { ok: boolean; id?: string; error?: string }

describe('端から端の 1 本 (ログイン → 投稿 → 届く → 既読)', () => {
  let port: number;
  const sockets: ClientSocket[] = [];

  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; resolve(); }));
  });
  afterAll(async () => {
    for (const s of sockets) s.close();
    appServer.close();
    await closeTestDb();
  });
  beforeEach(async () => { await cleanTestDb(); });

  const login = async (login_id: string, password: string) => {
    const res = await request(app).post('/api/auth/login').send({ login_id, password });
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    return res.body as { token: string; user: { id: string } };
  };
  const connect = (token: string) => new Promise<ClientSocket>((resolve, reject) => {
    const s = Client(`http://localhost:${port}`, { auth: { token } });
    sockets.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
  const next = <T,>(s: ClientSocket, event: string, ms = 5000) => new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} が ${ms}ms 届かない`)), ms);
    s.once(event, (d: T) => { clearTimeout(t); resolve(d); });
  });
  const unreadOf = async (token: string, roomId: string) => {
    const res = await request(app).get('/api/rooms').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const room = (res.body.rooms as Array<{ id: string; unread_count: number }>).find((r) => r.id === roomId);
    expect(room).toBeDefined();   // ★ RLS で一覧から消えていないか
    return room!.unread_count;
  };

  it('★ 2 人が部屋で話し、既読が送った人に返る。部屋の外の人には見えない', async () => {
    await createTestUser({ login_id: 'JOURNEY_A', display_name: '送る人', password: 'pass123' });
    await createTestUser({ login_id: 'JOURNEY_B', display_name: '受ける人', password: 'pass123' });
    await createTestUser({ login_id: 'JOURNEY_C', display_name: '部屋の外の人', password: 'pass123' });

    // 1. ログイン (本物の口)
    const a = await login('JOURNEY_A', 'pass123');
    const b = await login('JOURNEY_B', 'pass123');
    const c = await login('JOURNEY_C', 'pass123');

    // 2. A が B を入れて部屋を作る
    const created = await request(app).post('/api/rooms').set('Authorization', `Bearer ${a.token}`).send({ name: '通しの部屋', member_ids: [b.user.id] });
    expect(created.status).toBe(201);
    const roomId = created.body.room.id as string;

    // 3. 2 人がつなぎ、部屋に入る
    const sa = await connect(a.token);
    const sb = await connect(b.token);
    sa.emit('room:join', roomId);
    sb.emit('room:join', roomId);
    await new Promise((r) => setTimeout(r, 150));

    // 4. A が投稿 → 受け取りの返事 (ack) と、B への配信
    const arrived = next<{ id: string; content: string; sender_id: string }>(sb, 'message:new');
    const ack = await new Promise<Ack>((resolve) => sa.emit('message:send', { room_id: roomId, content: '通しのテスト' }, (x: Ack) => resolve(x)));
    expect(ack.ok).toBe(true);
    const msg = await arrived;
    expect(msg).toMatchObject({ id: ack.id, content: '通しのテスト', sender_id: a.user.id });

    // 5. B の一覧で未読 1
    expect(await unreadOf(b.token, roomId)).toBe(1);

    // 6. B が読む → A に「既読 1」が届く (画面と同じ REST の既読。socket の message:read の受け口は 12-30 に消した #701)
    const readBack = next<{ room_id: string; read_counts: Record<string, number> }>(sa, 'message:read');
    const readRes = await request(app).post(`/api/rooms/${roomId}/read`).set('Authorization', `Bearer ${b.token}`).send({ message_ids: [msg.id] });
    expect(readRes.status).toBe(200);
    const rc = await readBack;
    expect(rc.room_id).toBe(roomId);
    expect(rc.read_counts[msg.id]).toBe(1);

    // 7. B の未読は 0 に
    expect(await unreadOf(b.token, roomId)).toBe(0);

    // 8. 部屋の外の C には見えない (一覧に出ない・中身は断る)
    const cRooms = await request(app).get('/api/rooms').set('Authorization', `Bearer ${c.token}`);
    expect((cRooms.body.rooms as Array<{ id: string }>).some((r) => r.id === roomId)).toBe(false);
    const cRoom = await request(app).get(`/api/rooms/${roomId}`).set('Authorization', `Bearer ${c.token}`);
    expect(cRoom.status).toBe(403);
  });
});
