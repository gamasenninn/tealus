/**
 * #673 RLS (docs/17 §7): 要求の中から出す知らせと、締めた決まり。
 * ★ どれも「要求の中 (= 利用者の文脈)」から流す。第 1 版の試しでは、この形のテストが 1 本も無かったので、知らせが黙って止まるのに気づけなかった
 * RLS_CONTEXT=1 のときだけ意味がある (無ければ飛ばす)
 */
const mockSend = jest.fn();
jest.mock('web-push', () => ({ __esModule: true, default: {
  setVapidDetails: jest.fn(), sendNotification: (...a: unknown[]) => mockSend(...a),
} }));

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { server as appServer, app } from '../../src/app.mts';
import { pool } from '../../src/db/pool.mts';
import { runAsUser } from '../../src/db/userContext.mts';
import { sendPushToUser } from '../../src/services/push.mts';
import { fireWebhooks } from '../../src/services/webhook.mts';
import { transcribeVoiceMessage } from '../../src/services/transcription.mts';

const on = process.env.RLS_CONTEXT === '1';
const d = on ? describe : describe.skip;

type U = Awaited<ReturnType<typeof createTestUser>>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean | Promise<boolean>, ms = 3000) => {
  for (let t = 0; t < ms; t += 50) { if (await f()) return true; await sleep(50); }
  return false;
};

d('RLS: 要求の中から出す知らせ・締めた決まり (#673)', () => {
  let port: number;
  let a: U, b: U, c: U;
  let roomId: string;
  const owner = () => getTestPool();

  beforeAll(async () => {
    await setupTestDb();
    expect(process.env.DB_PORT).toBe('5433');
    await new Promise<void>((r) => appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; r(); }));
  });
  afterAll(async () => { appServer.close(); await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
    a = await createTestUser({ login_id: 'EMP901', display_name: 'A' });
    b = await createTestUser({ login_id: 'EMP902', display_name: 'B' });
    c = await createTestUser({ login_id: 'EMP903', display_name: 'C' });
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${a.token}`)
      .send({ name: '三人の部屋', member_ids: [b.user.id, c.user.id] })).body.room.id;
    await owner().query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh_key, auth_key) VALUES ($1, 'https://example.invalid/b', 'k', 'a')`, [b.user.id]);
  });

  it('画面から投稿すると (socket)、同じ部屋のオフラインの B にプッシュが出る', async () => {
    const s: ClientSocket = Client(`http://localhost:${port}`, { auth: { token: a.token }, transports: ['websocket'] });
    await new Promise<void>((r, j) => { s.on('connect', () => r()); s.on('connect_error', j); });
    s.emit('room:join', roomId);
    await sleep(200);
    s.emit('message:send', { room_id: roomId, content: 'こんにちは' });
    const ok = await until(() => mockSend.mock.calls.some((x) => x[0].endpoint === 'https://example.invalid/b'));
    s.close();
    expect(ok).toBe(true);
  });

  it('着信のプッシュ: A の文脈から B に出せる (sendPushToUser の中で切り替わる)', async () => {
    await runAsUser(a.user.id, () => sendPushToUser(b.user.id, { title: '📞 着信', body: 'A からの通話' }));
    expect(mockSend).toHaveBeenCalled();
  });

  it('全部の部屋に共通の webhook (room_id 空) が、管理者でない A の操作で出る', async () => {
    const hits: string[] = [];
    const srv = http.createServer((req, res) => { hits.push(req.url ?? ''); res.end('ok'); });
    await new Promise<void>((r) => srv.listen(0, () => r()));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`;
    await owner().query(`INSERT INTO webhooks (url, events, is_active, room_id) VALUES ($1, ARRAY['message.updated'], true, NULL)`, [url]);
    await runAsUser(a.user.id, () => fireWebhooks('message.updated', roomId, { room: { id: roomId } } as never));
    const ok = await until(() => hits.length > 0);
    srv.close();
    expect(ok).toBe(true);
  });

  it('音声の文字起こしは送った人でなく人のいない仕事として書き戻す: 送り主が部屋を外れたあとでも状態を書ける', async () => {
    // ★ Jest の中では文字起こしは必ず途中で失敗する (file-type の動的 import が Jest で動かない)。その失敗の書き戻し (status = 'error') を使う:
    //   送った人 (B) の文脈のままなら、部屋を外れた B には行が見えず 0 行 → 'pending' のまま残る。人のいない仕事に切り替わっていれば 'error' になる
    const { rows: [m] } = await owner().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, NULL, 'voice') RETURNING id`, [roomId, b.user.id]);
    await owner().query(`INSERT INTO voice_transcriptions (message_id, status) VALUES ($1, 'pending')`, [m.id]);
    await owner().query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, b.user.id]);   // 送り主が外れた
    await runAsUser(b.user.id, () => transcribeVoiceMessage(m.id, 'voices/none.webm', null, roomId)).catch(() => null);
    const { rows } = await owner().query(`SELECT status FROM voice_transcriptions WHERE message_id = $1`, [m.id]);
    expect(rows[0].status).toBe('error');
  });

  it('退会すると「退会しました」が出る (退会した本人の文脈から)', async () => {
    const res = await request(app).delete(`/api/rooms/${roomId}/members/me`).set('Authorization', `Bearer ${c.token}`);
    expect(res.status).toBeLessThan(300);
    const { rows } = await owner().query(`SELECT content FROM messages WHERE room_id = $1 AND type = 'system' AND sender_id = $2`, [roomId, c.user.id]);
    expect(rows.length).toBe(1);
  });

  it('同じ宛先 (endpoint) を別の人が登録すると、前の人の行が消える (他人の行の掃除は人のいない仕事、#701)', async () => {
    const ep = 'https://example.invalid/shared-browser';
    const body = { endpoint: ep, p256dh_key: 'k', auth_key: 'a' };
    expect((await request(app).post('/api/push/subscribe').set('Authorization', `Bearer ${a.token}`).send(body)).status).toBeLessThan(300);
    expect((await request(app).post('/api/push/subscribe').set('Authorization', `Bearer ${c.token}`).send(body)).status).toBeLessThan(300);
    const { rows } = await owner().query<{ user_id: string }>(`SELECT user_id FROM push_subscriptions WHERE endpoint = $1`, [ep]);
    expect(rows.map((r) => r.user_id)).toEqual([c.user.id]);
  });

  it('消すと控えができ、消した本人には控えが読めない (管理者だけ)', async () => {
    const { rows: [m] } = await owner().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, '消す本文') RETURNING id`, [roomId, a.user.id]);
    const res = await request(app).delete(`/api/rooms/${roomId}/messages/${m.id}`).set('Authorization', `Bearer ${a.token}`);
    expect(res.status).toBe(200);
    const kept = await owner().query(`SELECT content FROM deleted_message_contents WHERE message_id = $1`, [m.id]);
    expect(kept.rows.map((x) => x.content)).toEqual(['消す本文']);
    const mine = await runAsUser(a.user.id, () => pool.query('SELECT 1 FROM deleted_message_contents'));
    expect(mine.rowCount).toBe(0);
    await expect(runAsUser(a.user.id, () => pool.query(
      `INSERT INTO deleted_message_contents (message_id, content, deleted_by) VALUES ($1, 'x', $2)`, [m.id, a.user.id]))).rejects.toThrow(/row-level security/);
  });

  it('§4.1-1 他人が作った空の部屋に自分を足せない・自分が作った空の部屋には足せる', async () => {
    const { rows: [r] } = await owner().query<{ id: string }>(`INSERT INTO rooms (type, name, created_by) VALUES ('group', '空', $1) RETURNING id`, [a.user.id]);
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)`, [r.id, b.user.id]))).rejects.toThrow(/row-level security/);
    const ok = await runAsUser(a.user.id, () => pool.query(`INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, 'admin')`, [r.id, a.user.id]));
    expect(ok.rowCount).toBe(1);
  });

  it('§4.1-2 投稿を直すときに送り主を変えられない', async () => {
    const { rows: [m] } = await owner().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'Bの投稿') RETURNING id`, [roomId, b.user.id]);
    await expect(runAsUser(a.user.id, () => pool.query(`UPDATE messages SET sender_id = $2 WHERE id = $1`, [m.id, a.user.id])))
      .rejects.toThrow(/sender_id/);
  });

  it('§4.1-3 ゲストにお知らせの部屋が見えない (社員には見える)', async () => {
    const g = await createTestUser({ login_id: 'GST901', display_name: 'ゲスト' });
    await owner().query(`UPDATE users SET role = 'guest' WHERE id = $1`, [g.user.id]);
    await owner().query(`INSERT INTO rooms (type, name, created_by, is_announcement) VALUES ('group', 'お知らせ', $1, true)`, [a.user.id]);
    const gr = await runAsUser(g.user.id, () => pool.query(`SELECT 1 FROM rooms WHERE is_announcement`));
    const cr = await runAsUser(c.user.id, () => pool.query(`SELECT 1 FROM rooms WHERE is_announcement`));
    expect(gr.rowCount).toBe(0);
    expect(cr.rowCount).toBe(1);
  });

  it('鍵の無い表は決めた 9 つだけ (表を足して docs/17 §4 に書き忘れたら落ちる)', async () => {
    const { rows } = await owner().query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity ORDER BY 1`);
    expect(rows.map((r) => r.relname)).toEqual([
      'dictionary_aliases', 'dictionary_terms', 'organon_sync_runs', 'portal_links', 'removed_media',
      'schema_migrations', 'stamp_packs', 'stamps', 'users',
    ]);
  });

  it('★ 読むときに行ごとに関数を呼ぶ決まりが無い (本番の大きさで 1.7 ms → 6 秒になった形、#674)', async () => {
    // FOR ALL の決まりは SELECT にも OR で効く。書くための決まりを FOR ALL にして行ごとの関数 (投稿が自分の部屋か) を入れると、
    // 読むたびに全部の行で関数を呼ぶ (12-02 本番の写し: 添付の数え上げ 1.7 ms → 6,175 ms・検索 370 ms → 3,263 ms)。テストの大きさでは見えない
    const { rows } = await owner().query<{ tablename: string; policyname: string }>(
      `SELECT tablename, policyname FROM pg_policies
        WHERE schemaname = 'public' AND cmd IN ('ALL', 'SELECT')
          AND (coalesce(qual, '') ~ 'app_message_in_my_rooms|app_is_member\\(' )`);
    expect(rows).toEqual([]);
  });

  it('本体用の口座は素通りでも全権でもなく、一時の表を作れない', async () => {
    const { rows: [r] } = await owner().query(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1`, [process.env.DB_USER]);
    expect(r).toEqual({ rolsuper: false, rolbypassrls: false });
    await expect(runAsUser(a.user.id, () => pool.query(`CREATE TEMP TABLE room_members (room_id uuid, user_id uuid)`)))
      .rejects.toThrow(/permission denied/);
  });
});
