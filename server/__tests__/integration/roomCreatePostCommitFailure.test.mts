/**
 * 部屋を作ったあと (COMMIT 後) の知らせが失敗しても、201 を返す (リファクタリングループ 29、12-01)
 *
 * ★ 部屋の作成 (グループ・1 対 1) は、知らせ (announceRoomJoined) が取引と同じ try にあり、そこで投げると
 *   COMMIT 済みなのに ROLLBACK (効かない) して 500 を返した。画面は「失敗」と見て作り直し、同じ部屋が 2 つできる
 */
import request from 'supertest';

jest.mock('../../src/services/roomJoined.mts', () => {
  const actual = jest.requireActual('../../src/services/roomJoined.mts');
  return { ...actual, announceRoomJoined: jest.fn(() => { throw new Error('知らせに失敗'); }) };
});

import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('部屋の作成: COMMIT 後の知らせの失敗', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => { await cleanTestDb(); });

  it('★ グループ: 知らせが投げても 201 を返し、メンバーも返す (部屋は 1 つ)', async () => {
    const u = await createTestUser({ login_id: 'EMP001', display_name: '田中' });
    const res = await request(app).post('/api/rooms').set('Authorization', `Bearer ${u.token}`).send({ name: '営業', member_ids: [] });
    expect(res.status).toBe(201);
    expect(res.body.members.map((m: { user_id: string }) => m.user_id)).toEqual([u.user.id]);
    const n = await getTestPool().query("SELECT count(*)::int n FROM rooms WHERE name = '営業'");
    expect(n.rows[0].n).toBe(1);
  });

  it('★ 1 対 1: 知らせが投げても 201 を返す', async () => {
    const a = await createTestUser({ login_id: 'EMP001', display_name: '田中' });
    const b = await createTestUser({ login_id: 'EMP002', display_name: '鈴木' });
    const res = await request(app).post('/api/rooms/direct').set('Authorization', `Bearer ${a.token}`).send({ partner_id: b.user.id });
    expect(res.status).toBe(201);
    expect(res.body.room.type).toBe('direct');
    expect(res.body.members.map((m: { user_id: string }) => m.user_id).sort()).toEqual([a.user.id, b.user.id].sort());
    const n = await getTestPool().query("SELECT count(*)::int n FROM rooms WHERE type = 'direct'");
    expect(n.rows[0].n).toBe(1);
  });
});
