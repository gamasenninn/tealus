/**
 * モニター画面の様子のカード GET /api/monitor/summary (docs/19 §4.4・§6.1 ②、#693、2026-12-17)
 *
 * ★ 数は全部「その人のモニターの範囲の部屋で」数える (管理者も)。入っていない部屋・1 対 1・出さない部屋の投稿は数に入らない
 * ★ 管理者だけのカード (見張り・班の便・通話・配達役) は一般の人には返さない
 * ★ 各項に「数えてはいけないもの」を並べて置く (範囲を外すと数が変わって落ちる形)
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { _setLastWatchdogResultsForTest } from '../../src/services/watchdogRunner.mts';
import { _setMonitorClockForTest, _setHeartbeatSendersForTest, _failMonitorItemForTest } from '../../src/services/monitorSummary.mts';

/**
 * ★ 時刻を止める (日本時間 12-17 12:00)。今日・今週・直近 10 分の区切りを、流した時刻 (0 時すぎなど) に左右されずに確かめる (監査 9・10)
 */
const NOW = Date.parse('2026-12-17T03:00:00.000Z');   // 日本時間 12-17 12:00


describe('様子のカード /api/monitor/summary', () => {
  type TestUser = Awaited<ReturnType<typeof createTestUser>>;
  let admin: TestUser, other: TestUser;
  let shown: string, shown2: string, outsideId: string;
  const outsideRoom = () => outsideId;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); _setLastWatchdogResultsForTest(null); _setMonitorClockForTest(null); _setHeartbeatSendersForTest(null); });
  // ★ 鼓動の送り主は既定では絞らない形にしておく (手元の設定ファイルの口座に左右されない)。絞る試験は個別に
  beforeAll(() => { _setMonitorClockForTest(() => NOW); _setHeartbeatSendersForTest({}); });

  const room = async (type: 'group' | 'direct', name: string | null, members: string[], hide = false) => {
    const p = getTestPool();
    const { rows: [r] } = await p.query<{ id: string }>(
      'INSERT INTO rooms (type, name, created_by, hide_from_monitor) VALUES ($1, $2, $3, $4) RETURNING id', [type, name, members[0], hide]);
    for (const [i, u] of members.entries()) {
      await p.query('INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, $3)', [r.id, u, i === 0 ? 'admin' : 'member']);
    }
    return r.id;
  };
  /** 止めた時刻 (NOW) から minutesAgo 分前の投稿 */
  const post = async (roomId: string, senderId: string, minutesAgo: number, type = 'text', deleted = false) => postAt(roomId, senderId, new Date(NOW - minutesAgo * 60_000).toISOString(), type, deleted);
  const postAt = async (roomId: string, senderId: string, iso: string, type = 'text', deleted = false) => {
    const { rows: [m] } = await getTestPool().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content, type, created_at, is_deleted)
       VALUES ($1, $2, 'x', $3, $4::timestamptz, $5) RETURNING id`, [roomId, senderId, type, iso, deleted]);
    return m.id;
  };
  const get = (token = admin.token) => request(app).get('/api/monitor/summary').set('Authorization', `Bearer ${token}`);

  beforeEach(async () => {
    await cleanTestDb();
    admin = await createTestUser({ login_id: 'EMP911', display_name: '管理者' });
    other = await createTestUser({ login_id: 'EMP912', display_name: 'ほかの人' });
    await getTestPool().query(`UPDATE users SET role = 'admin' WHERE id = $1`, [admin.user.id]);
    shown = await room('group', '見せる部屋', [admin.user.id, other.user.id]);
    shown2 = await room('group', '見せる部屋 2', [admin.user.id, other.user.id]);
    const hidden = await room('group', '出さない部屋', [admin.user.id, other.user.id], true);
    const direct = await room('direct', null, [admin.user.id, other.user.id]);
    const outside = await room('group', '入っていない部屋', [other.user.id]);
    outsideId = outside;
    await post(shown, other.user.id, 1);
    await post(shown, other.user.id, 2);
    await post(shown, other.user.id, 30);
    await post(shown, other.user.id, 1, 'text', true);    // 消した投稿は数えない
    await post(shown2, other.user.id, 3);
    const voiceShown = await post(shown, other.user.id, 4, 'voice');
    await getTestPool().query(`INSERT INTO voice_transcriptions (message_id, status) VALUES ($1, 'done')`, [voiceShown]);
    // 数えてはいけない部屋 (どれも今日・直近 10 分)
    for (const r of [hidden, direct, outside]) {
      await post(r, other.user.id, 1);
      const v = await post(r, other.user.id, 2, 'voice');
      await getTestPool().query(`INSERT INTO voice_transcriptions (message_id, status) VALUES ($1, 'transcribing')`, [v]);
    }
  });

  it('ログインしていなければ断る', async () => {
    expect((await request(app).get('/api/monitor/summary')).status).toBe(401);
  });

  it('★ 管理者でも、数はモニターの範囲の部屋だけ (入っていない・1 対 1・出さない部屋は入らない)', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    // 見せる部屋 4 (3 text + 1 voice) + 見せる部屋 2 1 = 5。消した 1 と範囲の外 6 は入らない
    expect(res.body.posts.today).toBe(5);
    expect(res.body.posts.last10min).toBe(4);
    expect(res.body.posts.rooms_today).toEqual([
      { room_id: shown, name: '見せる部屋', count: 4 },
      { room_id: shown2, name: '見せる部屋 2', count: 1 },
    ]);
    const week = res.body.posts.week as Array<{ date: string; count: number }>;
    expect(week).toHaveLength(7);
    expect(week[6].count).toBe(5);
    expect(res.body.voice).toEqual({ today: 1, done: 1, working: 0, error: 0, none: 0 });
  });

  it('★ 一般の人も、自分のモニターの範囲で数える', async () => {
    const res = await get(other.token);
    expect(res.status).toBe(200);
    // other は「入っていない部屋」(other だけの部屋) のメンバーなので、そこは other の範囲に入る (2 件)。出さない・1 対 1 は入らない
    expect(res.body.posts.today).toBe(7);
    expect(res.body.voice).toEqual({ today: 2, done: 1, working: 1, error: 0, none: 0 });
  });

  it('★ 一般の人には管理者だけのカードを返さない', async () => {
    _setLastWatchdogResultsForTest({ at: new Date().toISOString(), items: [{ id: 'backup', state: 'ok' }] });
    const res = await get(other.token);
    expect(res.body.viewer).toBe('general');
    expect(res.body).not.toHaveProperty('watchdogs');
    expect(res.body).not.toHaveProperty('courier');
    expect(Object.keys(res.body.health).sort()).toEqual(['ai', 'core']);
  });

  it('管理者には見張り・班の便・通話も返す', async () => {
    _setLastWatchdogResultsForTest({ at: '2026-12-17T05:00:00.000Z', items: [{ id: 'backup', state: 'ok' }, { id: 'radio', state: 'down' }] });
    await getTestPool().query(
      `INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'courier', $2::timestamptz, $3)`,
      [other.user.id, new Date(NOW - 30_000).toISOString(), JSON.stringify({ bridges: { a: { state: 'ok', pending: 2 }, b: { state: 'blocked', pending: 0 } } })]);
    const res = await get();
    expect(res.body.viewer).toBe('admin');
    expect(res.body.watchdogs).toEqual({ at: '2026-12-17T05:00:00.000Z', items: [{ id: 'backup', state: 'ok' }, { id: 'radio', state: 'down' }] });
    expect(res.body.courier.pending).toBe(2);
    expect(res.body.courier.teams).toEqual([{ name: 'a', state: 'ok', pending: 2, since: null }, { name: 'b', state: 'blocked', pending: 0, since: null }]);
    expect(res.body.health).toHaveProperty('rtc');
    expect(res.body.health).toHaveProperty('courier', true);
  });

  it('★ 12-17 18:12 配達役が 2 台 (本機とバックアップマシン) のとき、班は両方を合わせて出す (新しい方だけを取ると班が 1 つに減ったり戻ったりした)', async () => {
    _setHeartbeatSendersForTest({ courier: [admin.user.id, other.user.id] });
    try {
      await getTestPool().query(
        `INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'courier', $3::timestamptz, $4), ($2, 'courier', $5::timestamptz, $6)`,
        [admin.user.id, other.user.id,
         new Date(NOW - 60_000).toISOString(), JSON.stringify({ bridges: { a: { state: 'idle', pending: 1 }, b: { state: 'busy', pending: 0 } } }),
         new Date(NOW - 10_000).toISOString(), JSON.stringify({ bridges: { c: { state: 'idle', pending: 0 } }, problem: '確認待ち' })]);
      const res = await get();
      expect(res.body.courier.teams.map((t: { name: string }) => t.name)).toEqual(['a', 'b', 'c']);
      expect(res.body.courier.pending).toBe(1);
      expect(res.body.courier.problem).toBe('確認待ち');
      expect(res.body.health.courier).toBe(true);
      expect(res.body.beats.courier).toBe(new Date(NOW - 60_000).toISOString());   // 古い方 (どちらかが止まれば分かるように)
    } finally { _setHeartbeatSendersForTest({}); }
  });

  it('★ 12-17 19:34 班ごとに「今の状態になった時刻」(since) を渡す。読めない値は null', async () => {
    await getTestPool().query(
      `INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'courier', $2::timestamptz, $3)`,
      [other.user.id, new Date(NOW - 30_000).toISOString(), JSON.stringify({ bridges: {
        a: { state: 'idle', pending: 0, since: '2026-12-17T05:00:00.000Z' },
        b: { state: 'busy', pending: 0, since: 'きのう' },
        c: { state: 'idle', pending: 0, since: 12345 },
        d: { state: 'idle', pending: 0 },
      } })]);
    const res = await get();
    const since = Object.fromEntries(res.body.courier.teams.map((t: { name: string; since: unknown }) => [t.name, t.since]));
    expect(since).toEqual({ a: '2026-12-17T05:00:00.000Z', b: null, c: null, d: null });
  });

  it('★ 配達役が 2 台のうち 1 台が止まっていれば、配達役は × (止まった方の班も古いまま出す)', async () => {
    _setHeartbeatSendersForTest({ courier: [admin.user.id, other.user.id] });
    try {
      await getTestPool().query(
        `INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'courier', $3::timestamptz, $4), ($2, 'courier', $5::timestamptz, $6)`,
        [admin.user.id, other.user.id,
         new Date(NOW - 30 * 60_000).toISOString(), JSON.stringify({ bridges: { a: { state: 'idle', pending: 0 } } }),
         new Date(NOW - 10_000).toISOString(), JSON.stringify({ bridges: { c: { state: 'idle', pending: 0 } } })]);
      const res = await get();
      expect(res.body.health.courier).toBe(false);
      expect(res.body.courier.teams.map((t: { name: string }) => t.name)).toEqual(['a', 'c']);
    } finally { _setHeartbeatSendersForTest({}); }
  });

  it('AI の○×は agent-server の鼓動で決める (3 分より古ければ ×、無ければ null)', async () => {
    expect((await get()).body.health.ai).toBeNull();
    await getTestPool().query(`INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'agent-server', $2::timestamptz, '{}')`, [other.user.id, new Date(NOW - 30_000).toISOString()]);
    expect((await get()).body.health.ai).toBe(true);
    await getTestPool().query(`UPDATE heartbeats SET last_seen = $1::timestamptz WHERE name = 'agent-server'`, [new Date(NOW - 10 * 60_000).toISOString()]);
    expect((await get()).body.health.ai).toBe(false);
    expect((await get()).body.health.core).toBe(true);
  });

  it('タスクはその人の分だけ (開いている数・期限が今日まで)', async () => {
    const p = getTestPool();
    await p.query(`INSERT INTO tasks (owner_id, title, status, due_date) VALUES ($1, 'a', 'open', '2026-12-17')`, [admin.user.id]);
    await p.query(`INSERT INTO tasks (owner_id, title, status, due_date) VALUES ($1, 'a2', 'open', '2026-12-18')`, [admin.user.id]);   // 明日 (日本時間) は数えない
    await p.query(`INSERT INTO tasks (owner_id, title, status) VALUES ($1, 'b', 'open')`, [admin.user.id]);
    await p.query(`INSERT INTO tasks (owner_id, title, status) VALUES ($1, 'c', 'done')`, [admin.user.id]);
    await p.query(`INSERT INTO tasks (owner_id, title, status) VALUES ($1, 'd', 'open')`, [other.user.id]);
    expect((await get()).body.tasks).toEqual({ open: 3, due: 1 });
    expect((await get(other.token)).body.tasks).toEqual({ open: 1, due: 0 });
  });

  it('★ 今週は日ごと (日本時間で区切る)。昨日 23:59 は今日に入らず、0:00 は今日 (監査 10)', async () => {
    await postAt(shown, other.user.id, '2026-12-16T14:59:00.000Z');   // 日本時間 12-16 23:59
    await postAt(shown, other.user.id, '2026-12-16T15:00:00.000Z');   // 日本時間 12-17 00:00
    await postAt(shown, other.user.id, '2026-12-11T00:00:00.000Z');   // 日本時間 12-11 09:00 (6 日前)
    await postAt(shown, other.user.id, '2026-12-10T14:59:00.000Z');   // 日本時間 12-10 23:59 (7 日前 = 今週の外)
    await postAt(outsideRoom(), other.user.id, '2026-12-14T00:00:00.000Z');   // 範囲の外の部屋は入らない
    const res = await get();
    expect(res.body.posts.today).toBe(6);
    expect(res.body.posts.week).toEqual([
      { date: '2026-12-11', count: 1 }, { date: '2026-12-12', count: 0 }, { date: '2026-12-13', count: 0 },
      { date: '2026-12-14', count: 0 }, { date: '2026-12-15', count: 0 }, { date: '2026-12-16', count: 1 },
      { date: '2026-12-17', count: 6 },
    ]);
  });

  it('★ 12-17 19:05 今月は 1 日から今日まで日ごと (日本時間で区切る・範囲の部屋だけ)', async () => {
    await postAt(shown, other.user.id, '2026-11-30T14:59:00.000Z');   // 日本時間 11-30 23:59 (先月 = 入らない)
    await postAt(shown, other.user.id, '2026-11-30T15:00:00.000Z');   // 日本時間 12-01 00:00
    await postAt(shown2, other.user.id, '2026-12-05T03:00:00.000Z');  // 日本時間 12-05 12:00 (今週の外・今月の中)
    await postAt(outsideRoom(), other.user.id, '2026-12-05T03:00:00.000Z');   // 範囲の外の部屋は入らない
    const res = await get();
    const month = res.body.posts.month as Array<{ date: string; count: number }>;
    expect(month).toHaveLength(17);
    expect(month[0]).toEqual({ date: '2026-12-01', count: 1 });
    expect(month[4]).toEqual({ date: '2026-12-05', count: 1 });
    expect(month[16]).toEqual({ date: '2026-12-17', count: 5 });
    expect(month.reduce((s, d) => s + d.count, 0)).toBe(7);
    expect(res.body.posts.week).toHaveLength(7);   // 今週の数は変わらない
    expect(res.body.posts.week[6].count).toBe(5);
  });

  it('★ 月の初めは今月が今週より短い (今週は先月にまたがって 7 日のまま)', async () => {
    _setMonitorClockForTest(() => Date.parse('2026-12-02T03:00:00.000Z'));   // 日本時間 12-02 12:00
    try {
      await postAt(shown, other.user.id, '2026-11-28T03:00:00.000Z');   // 日本時間 11-28 (今週の中・先月)
      await postAt(shown, other.user.id, '2026-12-01T03:00:00.000Z');   // 日本時間 12-01
      const res = await get();
      expect(res.body.posts.month).toEqual([{ date: '2026-12-01', count: 1 }, { date: '2026-12-02', count: 0 }]);
      expect(res.body.posts.week).toHaveLength(7);
      expect(res.body.posts.week[0].date).toBe('2026-11-26');
      expect(res.body.posts.week[2]).toEqual({ date: '2026-11-28', count: 1 });
    } finally { _setMonitorClockForTest(() => NOW); }
  });

  it('★ 1 日の 0 時直後は今月が 1 日だけ (前の日 23:59 は入らない)', async () => {
    _setMonitorClockForTest(() => Date.parse('2026-11-30T15:03:00.000Z'));   // 日本時間 12-01 00:03
    try {
      await postAt(shown, other.user.id, '2026-11-30T14:59:00.000Z');   // 日本時間 11-30 23:59
      await postAt(shown, other.user.id, '2026-11-30T15:01:00.000Z');   // 日本時間 12-01 00:01
      const res = await get();
      expect(res.body.posts.month).toEqual([{ date: '2026-12-01', count: 1 }]);
      expect(res.body.posts.week).toHaveLength(7);
      expect(res.body.posts.week[5]).toEqual({ date: '2026-11-30', count: 1 });
    } finally { _setMonitorClockForTest(() => NOW); }
  });

  it('★ 31 日は今月が 31 日分 (1 日 0:00 から入る)', async () => {
    _setMonitorClockForTest(() => Date.parse('2026-12-31T03:00:00.000Z'));   // 日本時間 12-31 12:00
    try {
      await postAt(shown, other.user.id, '2026-11-30T15:00:00.000Z');   // 日本時間 12-01 00:00
      const res = await get();
      expect(res.body.posts.month).toHaveLength(31);
      expect(res.body.posts.month[0]).toEqual({ date: '2026-12-01', count: 1 });
      expect(res.body.posts.month[30].date).toBe('2026-12-31');
    } finally { _setMonitorClockForTest(() => NOW); }
  });

  it('★ 直近 10 分は 0 時をまたいでも数える', async () => {
    _setMonitorClockForTest(() => Date.parse('2026-12-16T15:03:00.000Z'));   // 日本時間 12-17 00:03
    try {
      await postAt(shown2, other.user.id, '2026-12-16T14:58:00.000Z');   // 日本時間 12-16 23:58 (5 分前・昨日)
      const res = await get();
      expect(res.body.posts.last10min).toBe(1);
      expect(res.body.posts.week[5]).toEqual({ date: '2026-12-16', count: expect.any(Number) });
    } finally { _setMonitorClockForTest(() => NOW); }
  });

  it('★ 声: 文字起こしの行が無い声は「なし」に数え、版が 2 つあれば最新の版で数える (足すと今日の数に合う)', async () => {
    const p = getTestPool();
    await post(shown, other.user.id, 5, 'voice');   // 文字起こしの行なし
    const v2 = await post(shown, other.user.id, 6, 'voice');
    await p.query(`INSERT INTO voice_transcriptions (message_id, status, version) VALUES ($1, 'error', 1), ($1, 'done', 2)`, [v2]);
    const v = (await get()).body.voice;
    expect(v).toEqual({ today: 3, done: 2, working: 0, error: 0, none: 1 });
    expect(v.done + v.working + v.error + v.none).toBe(v.today);
  });

  it('★ 一般の人の画面でも AI の○×が出る (鼓動の表は自分の行しか読めないので、本体の口座で読んで○×だけ返す。監査 1)', async () => {
    await getTestPool().query(`INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'agent-server', $2::timestamptz, '{}')`, [admin.user.id, new Date(NOW - 30_000).toISOString()]);
    const res = await get(other.token);
    expect(res.body.health.ai).toBe(true);
    expect(res.body).not.toHaveProperty('courier');
  });

  it('★ 鼓動は決まった送り主のものだけ読む (ほかの機械の口座が同じ名前で送っても○にならない。監査 6)', async () => {
    _setHeartbeatSendersForTest({ 'agent-server': [admin.user.id], courier: [admin.user.id] });
    try {
      await getTestPool().query(
        `INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'agent-server', $2::timestamptz, '{}'), ($1, 'courier', $2::timestamptz, '{"bridges":{"z":{"state":"ok","pending":9}}}')`,
        [other.user.id, new Date(NOW - 30_000).toISOString()]);
      const res = await get();
      expect(res.body.health.ai).toBeNull();
      expect(res.body.courier).toBeNull();
    } finally { _setHeartbeatSendersForTest({}); }
  });

  it('★ 12-17 §4.5 今日の部屋は上位 6 で切らず、範囲の部屋の全部を返す (カードの詳細で全部を出すため。範囲の外は入らないまま)', async () => {
    const many: string[] = [];
    for (let i = 0; i < 6; i++) { const r = await room('group', `足した部屋 ${i}`, [admin.user.id, other.user.id]); many.push(r); await post(r, other.user.id, 1); }
    const res = await get();
    const ids = (res.body.posts.rooms_today as Array<{ room_id: string }>).map((r) => r.room_id);
    expect(ids).toHaveLength(8);
    expect(new Set(ids)).toEqual(new Set([shown, shown2, ...many]));
    expect(ids).not.toContain(outsideId);
    expect(ids[0]).toBe(shown);   // 多い順
    // 一般の人: 管理者だけが入っている部屋は入らない
    const adminOnly = await room('group', '管理者だけの部屋', [admin.user.id]);
    await post(adminOnly, admin.user.id, 1);
    const general = await get(other.token);
    expect((general.body.posts.rooms_today as Array<{ room_id: string }>).map((r) => r.room_id)).not.toContain(adminOnly);
    expect(((await get()).body.posts.rooms_today as Array<{ room_id: string }>).map((r) => r.room_id)).toContain(adminOnly);
  });

  it('★ 12-17 §4.5 鼓動の時刻 (beats): 全員に AI の時刻だけ、配達役の時刻は管理者だけ。中身は返さない', async () => {
    const at = new Date(NOW - 30_000).toISOString();
    await getTestPool().query(
      `INSERT INTO heartbeats (user_id, name, last_seen, info) VALUES ($1, 'agent-server', $2::timestamptz, '{"secret":"x"}'), ($1, 'courier', $2::timestamptz, '{"secret":"y","bridges":{"班x":{"state":"ok","pending":0,"secret_note":"z"}}}')`,   // ★ 監査 5: 配達役の鼓動の知らない鍵も管理者に返さない
      [admin.user.id, at]);
    const g = await get(other.token);
    expect(g.body.beats).toEqual({ ai: at });
    const a = await get();
    expect(a.body.beats).toEqual({ ai: at, courier: at });
    expect(JSON.stringify(a.body)).not.toContain('secret');
  });

  it('鼓動が無ければ beats の時刻は null', async () => {
    expect((await get(other.token)).body.beats).toEqual({ ai: null });
  });

  it('★ どれか 1 つが読めなくても全体は返す (その項だけ null。監査 3)', async () => {
    _failMonitorItemForTest('tasks');
    try {
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.tasks).toBeNull();
      expect(res.body.posts.today).toBe(5);
      expect(res.body.voice.today).toBe(1);
    } finally { _failMonitorItemForTest(null); }
  });
});
