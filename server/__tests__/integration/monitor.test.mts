/**
 * モニター画面の口 (docs/19 §4・§6.1、#693、2026-12-17)
 *
 * ★ 見せる範囲は「メンバーの部屋」かつ「1 対 1 でない」かつ「モニターに出さないでない」。管理者も同じ (RLS の例外を使わない)。
 * ★ docs/19 §8 ① の終わりの印: 管理者の口座で、入っていない部屋・1 対 1・出さない部屋が REST に届かない。
 * ★ 各項に「見えてはいけないもの」を並べて置く (全部返せば通る形にしないため)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { _resetMonitorTermsCacheForTest } from '../../src/services/monitorTerms.mts';

describe('モニターの口 /api/monitor/*', () => {
  type TestUser = Awaited<ReturnType<typeof createTestUser>>;
  let admin: TestUser, other: TestUser;
  let shown: string, hidden: string, direct: string, outside: string;
  const msg: Record<string, string> = {};

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  const room = async (type: 'group' | 'direct', name: string | null, members: string[], hide = false) => {
    const p = getTestPool();
    const { rows: [r] } = await p.query<{ id: string }>(
      'INSERT INTO rooms (type, name, created_by, hide_from_monitor) VALUES ($1, $2, $3, $4) RETURNING id', [type, name, members[0], hide]);
    for (const [i, u] of members.entries()) {
      await p.query('INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, $3)', [r.id, u, i === 0 ? 'admin' : 'member']);
    }
    return r.id;
  };
  const post = async (roomId: string, senderId: string, content: string, seconds: number, deleted = false) => {
    const { rows: [m] } = await getTestPool().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content, type, created_at, is_deleted)
       VALUES ($1, $2, $3, 'text', now() + make_interval(secs => $4), $5) RETURNING id`, [roomId, senderId, content, seconds, deleted]);
    return m.id;
  };
  const get = (url: string, token = admin.token) => request(app).get(url).set('Authorization', `Bearer ${token}`);

  beforeEach(async () => {
    await cleanTestDb();
    admin = await createTestUser({ login_id: 'EMP901', display_name: '管理者' });
    other = await createTestUser({ login_id: 'EMP902', display_name: 'ほかの人' });
    await getTestPool().query(`UPDATE users SET role = 'admin' WHERE id = $1`, [admin.user.id]);
    shown = await room('group', '見せる部屋', [admin.user.id, other.user.id]);
    hidden = await room('group', '出さない部屋', [admin.user.id, other.user.id], true);
    direct = await room('direct', null, [admin.user.id, other.user.id]);
    outside = await room('group', '入っていない部屋', [other.user.id]);
    msg.shown1 = await post(shown, other.user.id, '見せる 1', 1);
    msg.shown2 = await post(shown, admin.user.id, '見せる 2', 2);
    msg.shownDeleted = await post(shown, other.user.id, '消した', 3, true);
    msg.shown3 = await post(shown, other.user.id, '見せる 3', 4);
    msg.hidden = await post(hidden, other.user.id, '出さない', 5);
    msg.direct = await post(direct, other.user.id, '1 対 1', 6);
    msg.outside = await post(outside, other.user.id, '入っていない', 7);
  });

  it('ログインしていなければ断る', async () => {
    expect((await request(app).get('/api/monitor/rooms')).status).toBe(401);
  });

  it('★ ゲストは断る', async () => {
    await getTestPool().query(`UPDATE users SET role = 'guest' WHERE id = $1`, [other.user.id]);
    expect((await get('/api/monitor/rooms', other.token)).status).toBe(403);
  });

  it('★ rooms: 管理者でも、メンバーの部屋のうち 1 対 1 でも出さないでもない部屋だけ', async () => {
    const res = await get('/api/monitor/rooms');
    expect(res.status).toBe(200);
    expect(res.body.rooms).toEqual([{ id: shown, name: '見せる部屋', type: 'group' }]);
  });

  it('★ recent: 範囲の部屋の投稿だけを新しい順に。部屋の名前つき・消したものは出さない', async () => {
    const res = await get('/api/monitor/recent');
    expect(res.status).toBe(200);
    const ids = res.body.messages.map((m: { id: string }) => m.id);
    expect(ids).toEqual([msg.shown3, msg.shown2, msg.shown1]);
    for (const bad of [msg.hidden, msg.direct, msg.outside, msg.shownDeleted]) expect(ids).not.toContain(bad);
    expect(res.body.messages[0]).toMatchObject({ room_id: shown, room_name: '見せる部屋', sender_display_name: 'ほかの人', content: '見せる 3' });
  });

  it('recent: limit で件数を切る (形の崩れた値は既定)', async () => {
    expect((await get('/api/monitor/recent?limit=1')).body.messages.map((m: { id: string }) => m.id)).toEqual([msg.shown3]);
    expect((await get('/api/monitor/recent?limit=abc')).body.messages).toHaveLength(3);
  });

  it('★ context: 前後を古い順に (消したものは出さない)。前と後の件数を選べる', async () => {
    const res = await get(`/api/monitor/context/${msg.shown2}`);
    expect(res.status).toBe(200);
    expect(res.body.room).toEqual({ id: shown, name: '見せる部屋' });
    expect(res.body.focus_id).toBe(msg.shown2);
    expect(res.body.messages.map((m: { id: string }) => m.id)).toEqual([msg.shown1, msg.shown2, msg.shown3]);
    const narrow = await get(`/api/monitor/context/${msg.shown2}?before=0&after=0`);
    expect(narrow.body.messages.map((m: { id: string }) => m.id)).toEqual([msg.shown2]);
  });

  it('★ context: 出さない部屋・1 対 1・入っていない部屋・消した投稿・形の崩れた ID は 404', async () => {
    for (const id of [msg.hidden, msg.direct, msg.outside, msg.shownDeleted, 'not-a-uuid']) {
      const res = await get(`/api/monitor/context/${id}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(/出さない|1 対 1|入っていない/);
    }
  });

  it('★ 部屋の設定の口で「モニターに出さない」を切り替えられる (部屋の管理者)。true / false 以外は断る', async () => {
    const put = (body: object, token = admin.token) => request(app).put(`/api/rooms/${shown}`).set('Authorization', `Bearer ${token}`).send(body);
    expect((await put({ hide_from_monitor: 'yes' })).status).toBe(400);
    expect((await put({ hide_from_monitor: true }, other.token)).status).toBe(403);   // 部屋の管理者でない
    const res = await put({ hide_from_monitor: true });
    expect(res.status).toBe(200);
    expect(res.body.room.hide_from_monitor).toBe(true);
    expect((await get('/api/monitor/rooms')).body.rooms).toEqual([]);
    expect((await get('/api/monitor/recent')).body.messages).toEqual([]);
    await put({ hide_from_monitor: false });
    expect((await get('/api/monitor/rooms')).body.rooms.map((r: { id: string }) => r.id)).toEqual([shown]);
  });

  it('★ 一般の人: 抜けた部屋に自分の投稿が残っていても、自分が作ったがメンバーでない部屋でも、出さない (RLS の例外を使わない)', async () => {
    const p = getTestPool();
    // 抜けた部屋: other が投稿してから抜ける
    const left = await room('group', '抜けた部屋', [admin.user.id, other.user.id]);
    const mine = await post(left, other.user.id, '抜ける前の自分の投稿', 8);
    await p.query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [left, other.user.id]);
    // 作ったがメンバーでない部屋
    const { rows: [made] } = await p.query<{ id: string }>(`INSERT INTO rooms (type, name, created_by) VALUES ('group', '作っただけの部屋', $1) RETURNING id`, [other.user.id]);
    await p.query('INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, $3)', [made.id, admin.user.id, 'admin']);
    const madeMsg = await post(made.id, admin.user.id, '作っただけの部屋の投稿', 9);
    const rooms = (await get('/api/monitor/rooms', other.token)).body.rooms.map((r: { id: string; name: string }) => r.name);
    expect(rooms).toEqual(['入っていない部屋', '見せる部屋']);   // other はこの 2 つのメンバー (抜けた部屋・作っただけの部屋は無い)
    const ids = (await get('/api/monitor/recent', other.token)).body.messages.map((m: { id: string }) => m.id);
    expect(ids).not.toContain(mine);
    expect(ids).not.toContain(madeMsg);
    expect(ids).toContain(msg.shown3);
    expect((await get(`/api/monitor/context/${mine}`, other.token)).status).toBe(404);
    expect((await get(`/api/monitor/context/${madeMsg}`, other.token)).status).toBe(404);
  });

  describe('terms (言葉のつながりの図の辞書)', () => {
    let dir: string;
    const saved = process.env.MONITOR_TERMS_DIR;
    beforeEach(() => {
      _resetMonitorTermsCacheForTest();
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monterms-'));
      fs.mkdirSync(path.join(dir, 'entries', 'kind-a'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'entries', 'kind-b'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'entries', 'kind-a', '言葉イ.yaml'), 'term: 言葉イ (注)\nstatus: confirmed   # メモ\naliases: [言葉イ, いの別名]   # メモ\nlinks: [言葉ロ, 無い言葉, 言葉イ]\n');
      fs.writeFileSync(path.join(dir, 'entries', 'kind-b', '言葉ロ.yaml'), 'term: 言葉ロ\nstatus: draft\nlinks: [\n  言葉イ,  # 戻り\n]\n');
      fs.writeFileSync(path.join(dir, 'entries', 'kind-b', 'メモ.txt'), 'yaml でないものは読まない');
      // ★ 監査 (4): 縦並びの書き方 (- 言葉) も読む。status の値が空でも次の行のキーを拾わない
      fs.writeFileSync(path.join(dir, 'entries', 'kind-b', '言葉ハ.yaml'), 'term: 言葉ハ\nstatus:\nscope: x\naliases:\n  - はの別名   # メモ\n  - "はの二"\nlinks:\n  - 言葉イ  # メモ\n  - 無い言葉\nhazard: |\n  - 言葉ロ\n');
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (saved === undefined) delete process.env.MONITOR_TERMS_DIR; else process.env.MONITOR_TERMS_DIR = saved;
      _resetMonitorTermsCacheForTest();
    });

    it('★ 置き場所が無ければ空 (図を出さない)', async () => {
      delete process.env.MONITOR_TERMS_DIR;
      expect((await get('/api/monitor/terms')).body).toEqual({ terms: [], links: [] });
      process.env.MONITOR_TERMS_DIR = path.join(dir, 'nothing-here');
      _resetMonitorTermsCacheForTest();
      expect((await get('/api/monitor/terms')).body).toEqual({ terms: [], links: [] });
    });

    it('★ 言葉 (ファイル名)・種類・状態・別名と、両端がある線だけ (向きを問わず 1 本・自分への線は捨てる)。一般の人にも同じもの', async () => {
      process.env.MONITOR_TERMS_DIR = dir;
      const res = await get('/api/monitor/terms', other.token);
      expect(res.status).toBe(200);
      const byId = Object.fromEntries(res.body.terms.map((t: { id: string }) => [t.id, t]));
      expect(byId['言葉イ']).toEqual({ id: '言葉イ', kind: 'kind-a', status: 'confirmed', aliases: ['言葉イ', 'いの別名'] });
      expect(byId['言葉ロ']).toEqual({ id: '言葉ロ', kind: 'kind-b', status: 'draft', aliases: [] });
      expect(byId['言葉ハ']).toEqual({ id: '言葉ハ', kind: 'kind-b', status: '', aliases: ['はの別名', 'はの二'] });
      expect(res.body.terms).toHaveLength(3);
      expect(res.body.links).toEqual(expect.arrayContaining([{ s: '言葉イ', t: '言葉ロ' }, { s: '言葉イ', t: '言葉ハ' }]));
      expect(res.body.links).toHaveLength(2);   // hazard: の中の「- 言葉ロ」は線にしない
    });
  });
});
