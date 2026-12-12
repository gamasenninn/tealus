/**
 * 機械用の口 (/api/bot/*) を、使う口座に合わせて閉じる (2026-12-07、12-06 Q0 の 6 番。小野さん判断 A)
 *
 * ★ 調べ (11-22〜12-06 の記録): この口を呼んでいたのは機械の口座 18 と「EC窓口」(人と同じ扱いの口座) だけ。
 *   EC窓口が使うのは「投稿を読む」「投稿する」の 2 つ。お客様・社員の口座からは 0 回
 * - お客様の口座は、この口を全部使えない
 * - 部屋に何かを鳴らす・出すだけの 3 つ (読み上げ・状態・鼓動) は、機械の口座だけ
 * - 人と同じ扱いの口座 (EC窓口) の「読む」「投稿する」は今までどおり
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('機械用の口: お客様は使えない・鳴らす口は機械だけ', () => {
  let bot: string; let person: string; let guest: string; let roomId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    const pool = getTestPool();
    const b = await createTestUser({ login_id: 'GATEBOT', display_name: '機械' });
    const p = await createTestUser({ login_id: 'GATEPERSON', display_name: '窓口' });
    const g = await createTestUser({ login_id: 'GATEGUEST', display_name: 'お客様' });
    await pool.query('UPDATE users SET is_bot = true WHERE id = $1', [b.user.id]);
    await pool.query("UPDATE users SET role = 'guest' WHERE id = $1", [g.user.id]);
    const room = await pool.query<{ id: string }>("INSERT INTO rooms (name, type, created_by) VALUES ('窓口の部屋', 'group', $1) RETURNING id", [p.user.id]);
    roomId = room.rows[0].id;
    for (const u of [b, p, g]) await pool.query('INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)', [roomId, u.user.id]);
    bot = b.token; person = p.token; guest = g.token;
  });

  const call = (token: string, method: 'get' | 'post', url: string, body: object = {}) =>
    request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);

  test('★★ お客様は、部屋のメンバーでも「読む」「投稿する」「部屋の一覧」を使えない (403)', async () => {
    expect((await call(guest, 'get', `/api/bot/messages?room_id=${roomId}`)).status).toBe(403);
    expect((await call(guest, 'post', '/api/bot/push', { room_id: roomId, content: 'x' })).status).toBe(403);
    expect((await call(guest, 'get', '/api/bot/rooms')).status).toBe(403);
    const n = await getTestPool().query('SELECT count(*)::int AS n FROM messages WHERE room_id = $1', [roomId]);
    expect(n.rows[0].n).toBe(0);
  });

  test('★★ 人と同じ扱いの口座 (EC窓口の形) の「読む」「投稿する」は今までどおり', async () => {
    expect((await call(person, 'post', '/api/bot/push', { room_id: roomId, content: 'こんにちは' })).status).toBe(201);
    expect((await call(person, 'get', `/api/bot/messages?room_id=${roomId}`)).status).toBe(200);
  });

  test.each([
    ['/api/bot/status', () => ({ room_id: roomId, status: 'thinking', message: 'x' })],
    ['/api/bot/heartbeat', () => ({ name: 'gate-test' })],
    ['/api/bot/tts-speak', () => ({ room_id: roomId, text: 'x' })],
    ['/api/bot/tts-audio', () => ({ room_id: roomId })],   // ★ 改善ループ 159: 読み上げの音声も鳴らす口 (12-07 に外れていた)
  ] as Array<[string, () => object]>)('★★ %s は機械の口座だけ (人の口座は 403)', async (url, body) => {
    const res = await call(person, 'post', url, body());
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/機械の口座/);
  });

  test('★ 機械の口座は、状態と鼓動を今までどおり使える', async () => {
    expect((await call(bot, 'post', '/api/bot/status', { room_id: roomId, status: 'thinking', message: 'x' })).status).toBe(200);
    expect((await call(bot, 'post', '/api/bot/heartbeat', { name: 'gate-test' })).status).toBe(200);
  });
});
