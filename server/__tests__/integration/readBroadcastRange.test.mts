/**
 * 改善ループ 142 (承認 6): 既読で部屋に配る「既読 N」は、既読の位置が動いて数が変わった投稿だけにする
 *
 * ★ 以前は画面が読み込んだ全部の ID (他の人の投稿) を送り、本体は送られた ID を全部数えて部屋に配っていた。
 *   既読は「人ごと・部屋ごとの位置」1 つなので、位置が 古い → 新しい に動いたとき数が変わるのは
 *   その間 (古い < 時刻 <= 新しい) にある、自分以外の投稿だけ。それ以外を配っても数は同じで、毎回の新着ごとに無駄に流れていた
 * ★ 配る範囲は本体が既読の位置から決める (画面が送る ID は「どこまで読んだか」を決めるためだけに使う)
 */
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { app, server as appServer } from '../../src/app.mts';

type ReadEvent = { room_id: string; read_counts: Record<string, number> };

describe('既読で配る「既読 N」は、位置が動いた範囲だけ (改善ループ 142)', () => {
  let port: number;
  const clients: ClientSocket[] = [];
  let me: { id: string; token: string };
  let other: { id: string; token: string };
  let roomId: string;

  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
  const until = async (ok: () => boolean, ms = 3000) => {
    for (const t0 = Date.now(); !ok() && Date.now() - t0 < ms;) await settle(25);
    await settle(150);   // 余分に届かないことも見る
  };
  const connect = (token: string, room: string) => new Promise<ClientSocket>((resolve, reject) => {
    const c = Client(`http://localhost:${port}`, { auth: { token }, transports: ['websocket'] });
    c.on('connect', () => { clients.push(c); c.emit('room:join', room); setTimeout(() => resolve(c), 300); });
    c.on('connect_error', reject);
  });
  const watch = async (token: string, room: string) => {
    const s = await connect(token, room);
    const got: ReadEvent[] = [];
    s.on('message:read', (d: ReadEvent) => got.push(d));
    return got;
  };
  // 時刻を決めて入れる (順番をはっきりさせるため)
  const insert = async (room: string, sender: string, minute: number, extra: { is_published?: boolean } = {}) =>
    (await getTestPool().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content, type, created_at, is_published)
       VALUES ($1, $2, $3, 'text', '2026-11-01T00:00:00Z'::timestamptz + make_interval(mins => $4), $5) RETURNING id`,
      [room, sender, `投稿 ${minute}`, minute, extra.is_published ?? false])).rows[0].id;
  const read = (token: string, room: string, ids: string[]) =>
    request(app).post(`/api/rooms/${room}/read`).set(auth(token)).send({ message_ids: ids });

  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => { appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; resolve(); }); });
  });
  afterAll(async () => { appServer.close(); await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const a = await createTestUser({ login_id: 'EMP1421', display_name: '読む人' });
    const b = await createTestUser({ login_id: 'EMP1422', display_name: '投稿した人' });
    me = { id: a.user.id, token: a.token };
    other = { id: b.user.id, token: b.token };
    roomId = (await request(app).post('/api/rooms').set(auth(other.token))
      .send({ name: '部屋', member_ids: [me.id] })).body.room.id;
  });
  afterEach(() => { while (clients.length) clients.pop()!.close(); });

  it('★★ 未読 3 件で一番新しい 1 件だけ送っても、3 件ぶんの「既読 N」が届く', async () => {
    const m1 = await insert(roomId, other.id, 1);
    const m2 = await insert(roomId, other.id, 2);
    const m3 = await insert(roomId, other.id, 3);
    const got = await watch(other.token, roomId);
    expect((await read(me.token, roomId, [m3])).status).toBe(200);
    await until(() => got.length > 0);
    expect(got).toEqual([{ room_id: roomId, read_counts: { [m1]: 1, [m2]: 1, [m3]: 1 } }]);
  });

  it('★★ 前に読んだ古い ID が混ざっていても、それは配らない (数は変わらないので)', async () => {
    const m1 = await insert(roomId, other.id, 1);
    const m2 = await insert(roomId, other.id, 2);
    await read(me.token, roomId, [m2]);
    const m3 = await insert(roomId, other.id, 3);
    const got = await watch(other.token, roomId);
    await read(me.token, roomId, [m1, m2, m3]);
    await until(() => got.length > 0);
    expect(got).toEqual([{ room_id: roomId, read_counts: { [m3]: 1 } }]);
  });

  // ★ 12-06 (Q0 の 3 番): 11-29 は「未読の知らせは今までどおり」と決めたが、同じ所をもう一度読むたびに自分の全部の窓が
  //   部屋の一覧を取り直していた (取り直しの約 2 割)。位置が動かなければ未読の数も変わらないので、知らせない
  it('★★ 位置が動かない (同じものをもう一度送った) なら message:read も、未読の知らせも出さない', async () => {
    const m1 = await insert(roomId, other.id, 1);
    await read(me.token, roomId, [m1]);
    await settle(500);   // 1 回目の知らせ (まとめる間 300ms) をやり過ごす
    const got = await watch(other.token, roomId);
    const mine = await connect(me.token, roomId);
    const unread: unknown[] = []; mine.on('unread:changed', (d: unknown) => unread.push(d));
    expect((await read(me.token, roomId, [m1])).status).toBe(200);
    await settle(700);
    expect(got).toEqual([]);
    expect(unread).toEqual([]);
  });

  it('★★ 位置が動いたら、未読の知らせは出る (AI の口でも同じ決まり。socket の既読の口は 12-30 に消した #701)', async () => {
    const m1 = await insert(roomId, other.id, 1);
    const mine = await connect(me.token, roomId);
    const unread: unknown[] = []; mine.on('unread:changed', (d: unknown) => unread.push(d));
    expect((await read(me.token, roomId, [m1])).status).toBe(200);
    await until(() => unread.length > 0);
    expect(unread).toEqual([{ room_id: roomId }]);
    await settle(400);
    unread.length = 0;
    expect((await read(me.token, roomId, [m1])).status).toBe(200);   // 同じ所をもう一度
    await settle(700);
    expect(unread).toEqual([]);
  });

  it('★ 自分の投稿は範囲に入れない (自分の既読では自分の投稿の数は変わらない)', async () => {
    const m1 = await insert(roomId, other.id, 1);
    const own = await insert(roomId, me.id, 2);
    const m3 = await insert(roomId, other.id, 3);
    const got = await watch(other.token, roomId);
    await read(me.token, roomId, [m3]);
    await until(() => got.length > 0);
    expect(got).toHaveLength(1);
    expect(Object.keys(got[0].read_counts).sort()).toEqual([m1, m3].sort());
    expect(got[0].read_counts[own]).toBeUndefined();
  });

  it('★ 前の既読の位置が無い部屋で 50 件を超えていても、配るのは新しい 50 件まで', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 55; i++) ids.push(await insert(roomId, other.id, i));
    const got = await watch(other.token, roomId);
    await read(me.token, roomId, [ids[54]]);
    await until(() => got.length > 0);
    expect(got).toHaveLength(1);
    const keys = Object.keys(got[0].read_counts);
    expect(keys).toHaveLength(50);
    expect(keys.sort()).toEqual(ids.slice(5).sort());
  });

  it('★ お知らせの部屋をメンバーでない人がホームで読んでも、投稿した人の画面に「既読 N」が届く (#551 のまま)', async () => {
    const outsider = await createTestUser({ login_id: 'EMP1423', display_name: 'メンバー外' });
    await getTestPool().query('UPDATE rooms SET is_announcement = true WHERE id = $1', [roomId]);
    const a1 = await insert(roomId, other.id, 1, { is_published: true });
    const draft = await insert(roomId, other.id, 2, { is_published: false });
    const a3 = await insert(roomId, other.id, 3, { is_published: true });
    const got = await watch(other.token, roomId);
    expect((await read(outsider.token, roomId, [a1, a3])).status).toBe(200);
    await until(() => got.length > 0);
    expect(got).toHaveLength(1);
    expect(got[0].read_counts).toEqual({ [a1]: 1, [a3]: 1 });
    expect(got[0].read_counts[draft]).toBeUndefined();
  });
  it('★ 改善ループ 143: AI の口 (bot の mark-read) で読んでも、位置が動いた範囲の「既読 N」が部屋に届く', async () => {
    // 以前は bot の既読は位置を進めるだけで配らず、次に誰かが部屋を読んだときの配り直しで追いついていた。
    // 142 で配り直しが「位置が動いた範囲だけ」になり、bot の分は開いている画面に届かないままになった
    const bot = await createTestUser({ login_id: 'BOT1431', display_name: '班' });
    await getTestPool().query('UPDATE users SET is_bot = true WHERE id = $1', [bot.user.id]);
    await getTestPool().query('INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)', [roomId, bot.user.id]);
    const m1 = await insert(roomId, other.id, 1);
    const m2 = await insert(roomId, other.id, 2);
    const got = await watch(other.token, roomId);
    const res = await request(app).post('/api/bot/mark-read').set(auth(bot.token)).send({ message_ids: [m2] });
    expect(res.status).toBe(200);
    await until(() => got.length > 0);
    expect(got).toEqual([{ room_id: roomId, read_counts: { [m1]: 1, [m2]: 1 } }]);
  });
});
