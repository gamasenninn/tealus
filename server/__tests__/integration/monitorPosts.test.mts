/**
 * モニター画面: 投稿の数の長い範囲 GET /api/monitor/posts?range=3m|6m|1y (docs/19 §4.5、#693、小野さん 2026-12-17 19:18)
 *
 * ★ 30 秒ごとの summary には入れない (タブを選んだときだけ取る)
 * ★ 3 か月・6 か月は週ごと (月曜はじまり・日本時間) 13 本 / 26 本、1 年は月ごと 12 本。最後の 1 本が今の (途中の) 期間
 * ★ 数えるのは summary と同じ範囲の部屋だけ (管理者も)。1 対 1・出さない部屋・入っていない部屋・消した投稿は入らない
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { _setMonitorClockForTest } from '../../src/services/monitorSummary.mts';

const NOW = Date.parse('2026-12-17T03:00:00.000Z');   // 日本時間 12-17 (木) 12:00。今週の月曜は 12-14

describe('投稿の数の長い範囲 /api/monitor/posts', () => {
  type TestUser = Awaited<ReturnType<typeof createTestUser>>;
  let admin: TestUser, other: TestUser;
  let shown: string, hidden: string, direct: string, outside: string;

  beforeAll(async () => { await setupTestDb(); _setMonitorClockForTest(() => NOW); });
  afterAll(async () => { _setMonitorClockForTest(null); await closeTestDb(); });

  const room = async (type: 'group' | 'direct', name: string | null, members: string[], hide = false) => {
    const p = getTestPool();
    const { rows: [r] } = await p.query<{ id: string }>(
      'INSERT INTO rooms (type, name, created_by, hide_from_monitor) VALUES ($1, $2, $3, $4) RETURNING id', [type, name, members[0], hide]);
    for (const [i, u] of members.entries()) {
      await p.query('INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, $3)', [r.id, u, i === 0 ? 'admin' : 'member']);
    }
    return r.id;
  };
  const postAt = async (roomId: string, iso: string, deleted = false) => {
    await getTestPool().query(
      `INSERT INTO messages (room_id, sender_id, content, type, created_at, is_deleted) VALUES ($1, $2, 'x', 'text', $3::timestamptz, $4)`,
      [roomId, other.user.id, iso, deleted]);
  };
  const get = (range: string | null, token = admin.token) =>
    request(app).get(`/api/monitor/posts${range === null ? '' : `?range=${range}`}`).set('Authorization', `Bearer ${token}`);
  type Bar = { start: string; count: number };
  const sum = (bars: Bar[]) => bars.reduce((s, b) => s + b.count, 0);

  beforeEach(async () => {
    await cleanTestDb();
    admin = await createTestUser({ login_id: 'EMP921', display_name: '管理者' });
    other = await createTestUser({ login_id: 'EMP922', display_name: 'ほかの人' });
    await getTestPool().query(`UPDATE users SET role = 'admin' WHERE id = $1`, [admin.user.id]);
    shown = await room('group', '見せる部屋', [admin.user.id, other.user.id]);
    hidden = await room('group', '出さない部屋', [admin.user.id, other.user.id], true);
    direct = await room('direct', null, [admin.user.id, other.user.id]);
    outside = await room('group', '入っていない部屋', [other.user.id]);
  });

  it('3 か月は週ごと 13 本 (月曜はじまり・日本時間)。日曜 23:59 は前の週、月曜 0:00 は次の週', async () => {
    await postAt(shown, '2026-12-13T14:59:00.000Z');   // 日本時間 12-13 (日) 23:59 → 12-07 の週
    await postAt(shown, '2026-12-13T15:00:00.000Z');   // 日本時間 12-14 (月) 00:00 → 12-14 の週
    await postAt(shown, '2026-12-17T02:00:00.000Z');   // 今日 → 12-14 の週
    const res = await get('3m');
    expect(res.status).toBe(200);
    expect(res.body.range).toBe('3m');
    expect(res.body.unit).toBe('week');
    const bars = res.body.bars as Bar[];
    expect(bars).toHaveLength(13);
    expect(bars[0].start).toBe('2026-09-21');
    expect(bars[12]).toEqual({ start: '2026-12-14', count: 2 });
    expect(bars[11]).toEqual({ start: '2026-12-07', count: 1 });
    expect(sum(bars)).toBe(3);
  });

  it('3 か月の最初の週より前 (日本時間 09-20 23:59) は入らない・最初の週の月曜 0:00 は入る', async () => {
    await postAt(shown, '2026-09-20T14:59:00.000Z');   // 日本時間 09-20 (日) 23:59
    await postAt(shown, '2026-09-20T15:00:00.000Z');   // 日本時間 09-21 (月) 00:00
    const bars = (await get('3m')).body.bars as Bar[];
    expect(bars[0]).toEqual({ start: '2026-09-21', count: 1 });
    expect(sum(bars)).toBe(1);
  });

  it('6 か月は週ごと 26 本', async () => {
    await postAt(shown, '2026-06-21T14:59:00.000Z');   // 日本時間 06-21 (日) 23:59 → 範囲の外
    await postAt(shown, '2026-06-21T15:00:00.000Z');   // 日本時間 06-22 (月) 00:00 → 最初の週
    const res = await get('6m');
    expect(res.body.unit).toBe('week');
    const bars = res.body.bars as Bar[];
    expect(bars).toHaveLength(26);
    expect(bars[0]).toEqual({ start: '2026-06-22', count: 1 });
    expect(bars[25].start).toBe('2026-12-14');
    expect(sum(bars)).toBe(1);
  });

  it('1 年は月ごと 12 本 (日本時間の月の境目)', async () => {
    await postAt(shown, '2025-12-31T14:59:00.000Z');   // 日本時間 2025-12-31 23:59 → 範囲の外
    await postAt(shown, '2025-12-31T15:00:00.000Z');   // 日本時間 2026-01-01 00:00 → 1 月
    await postAt(shown, '2026-11-30T14:59:00.000Z');   // 日本時間 11-30 23:59 → 11 月
    await postAt(shown, '2026-11-30T15:00:00.000Z');   // 日本時間 12-01 00:00 → 12 月
    const res = await get('1y');
    expect(res.body.unit).toBe('month');
    const bars = res.body.bars as Bar[];
    expect(bars).toHaveLength(12);
    expect(bars[0]).toEqual({ start: '2026-01-01', count: 1 });
    expect(bars[10]).toEqual({ start: '2026-11-01', count: 1 });
    expect(bars[11]).toEqual({ start: '2026-12-01', count: 1 });
    expect(sum(bars)).toBe(3);
  });

  it('範囲の部屋だけ数える (1 対 1・出さない部屋・入っていない部屋・消した投稿・今より後は入らない)', async () => {
    await postAt(shown, '2026-12-15T03:00:00.000Z');
    await postAt(hidden, '2026-12-15T03:00:00.000Z');
    await postAt(direct, '2026-12-15T03:00:00.000Z');
    await postAt(outside, '2026-12-15T03:00:00.000Z');
    await postAt(shown, '2026-12-15T03:00:00.000Z', true);
    await postAt(shown, '2026-12-17T04:00:00.000Z');   // 止めた時刻より後
    for (const r of ['3m', '6m', '1y']) {
      expect(sum((await get(r)).body.bars)).toBe(1);
    }
    // 入っていない部屋は、入っている人には数える (範囲は人ごと)
    expect(sum((await get('3m', other.token)).body.bars)).toBe(2);
  });

  it('range が無い・知らない値なら 400', async () => {
    expect((await get(null)).status).toBe(400);
    expect((await get('2y')).status).toBe(400);
    expect((await get('week')).status).toBe(400);
  });
});
