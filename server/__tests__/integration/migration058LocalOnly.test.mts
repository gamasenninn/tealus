/**
 * 058 「外に出さない」部屋 (docs/18 §4.9・§8 未決 20、#692、2026-12-22 に repo へ入れた)
 *
 * ★ 12-18 に作った本体の読み方は `to_jsonb(r) ->> 'ai_local_only'` で、列が無い間は札なしとして動いていた。
 *   058 で列が入ったあとも、既定 false = 今までどおり外の AI が答える、が変わらないことを確かめる
 * ★ 付け外しは部屋の設定の口 (PUT /api/rooms/:id) で、システム管理者だけ (services/roomUpdate.mts)
 */
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { app } from '../../src/app.mts';

const makeRoom = async (token: string, name: string): Promise<string> =>
  (await request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`).send({ name, member_ids: [] })).body.room.id;

const SQL_058 = fs.readFileSync(path.join(import.meta.dirname, '../../src/db/migrations/058_rooms_ai_local_only.sql'), 'utf8');

describe('058 rooms.ai_local_only', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => { await cleanTestDb(); });

  it('★ 列があり、既定は false (付けない = 今までどおり)・空にはできない', async () => {
    const pool = getTestPool();
    const col = (await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'rooms' AND column_name = 'ai_local_only'`,
    )).rows;
    expect(col).toEqual([{ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }]);
  });

  it('2 回流しても止まらない (IF NOT EXISTS)・今ある部屋は false のまま', async () => {
    const pool = getTestPool();
    const { token } = await createTestUser({ login_id: 'EMP058', display_name: '持ち主' });
    const room = await makeRoom(token, '058 の部屋');
    await pool.query(SQL_058);
    const v = (await pool.query(`SELECT ai_local_only FROM rooms WHERE id = $1`, [room])).rows[0].ai_local_only;
    expect(v).toBe(false);
  });

  it('★ システム管理者は部屋の設定の口で付け外しでき、部屋の中身にも載る', async () => {
    const { user: admin, token } = await createTestUser({ login_id: 'ADM058', display_name: '管理者' });
    await getTestPool().query("UPDATE users SET role = 'admin' WHERE id = $1", [admin.id]);
    const room = await makeRoom(token, '外に出さない部屋');
    const on = await request(app).put(`/api/rooms/${room}`).set('Authorization', `Bearer ${token}`).send({ ai_local_only: true });
    expect(on.status).toBe(200);
    expect((await getTestPool().query(`SELECT ai_local_only FROM rooms WHERE id = $1`, [room])).rows[0].ai_local_only).toBe(true);
    const got = await request(app).get(`/api/rooms/${room}`).set('Authorization', `Bearer ${token}`);
    expect(got.status).toBe(200);
    expect((got.body.room ?? got.body).ai_local_only).toBe(true);
    const off = await request(app).put(`/api/rooms/${room}`).set('Authorization', `Bearer ${token}`).send({ ai_local_only: false });
    expect(off.status).toBe(200);
    expect((await getTestPool().query(`SELECT ai_local_only FROM rooms WHERE id = $1`, [room])).rows[0].ai_local_only).toBe(false);
  });

  it('★ 部屋の管理者でも、システム管理者でなければ 403 (外すと中身が外の AI に出るため)', async () => {
    const { token } = await createTestUser({ login_id: 'EMP058B', display_name: '部屋の持ち主' });
    const room = await makeRoom(token, '持ち主の部屋');
    const res = await request(app).put(`/api/rooms/${room}`).set('Authorization', `Bearer ${token}`).send({ ai_local_only: true });
    expect(res.status).toBe(403);
    expect((await getTestPool().query(`SELECT ai_local_only FROM rooms WHERE id = $1`, [room])).rows[0].ai_local_only).toBe(false);
  });
});
