/**
 * グループを作る前の確かめ (メンバーが有効か・同じ名前の数) で DB が失敗したら 500 を返す (リファクタリングループ 40、12-01)
 *
 * ★ 2 つの問い合わせは try の外にあった。Express 4 は async の失敗を拾わないので、
 *   応答が返らず、画面は時間切れまで待った (サーバには unhandledRejection の 1 行だけが残る)
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { pool } from '../../src/db/pool.mts';
import { setupTestDb, cleanTestDb, closeTestDb } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('グループ作成の確かめで DB が失敗する', () => {
  let token: string;
  let otherId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    token = (await createTestUser({ login_id: 'EMP401', display_name: '作る人' })).token;
    otherId = (await createTestUser({ login_id: 'EMP402', display_name: '入る人' })).user.id;
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const failWhen = (needle: string) => {
    const real = pool.query.bind(pool) as (...a: unknown[]) => unknown;
    jest.spyOn(pool, 'query').mockImplementation(((...a: unknown[]) => {
      if (typeof a[0] === 'string' && a[0].includes(needle)) return Promise.reject(new Error('DB が落ちた'));
      return real(...a);
    }) as never);
  };
  const expectNoRoom = async () => {
    const res = await create();
    expect(res.status).toBe(500);
    expect(res.body.error).toBeTruthy();
    jest.restoreAllMocks();
    const n = await pool.query("SELECT count(*)::int n FROM rooms WHERE name = '確かめの部屋'");
    expect(n.rows[0].n).toBe(0);   // 取引の前で止まった
  };
  const create = () => request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`)
    .timeout(3000).send({ name: '確かめの部屋', member_ids: [otherId] });

  it('★ メンバーの確かめで失敗 → 500', async () => {
    failWhen('FROM users WHERE id = ANY');
    await expectNoRoom();
  });
  it('★ 同じ名前の数で失敗 → 500', async () => {
    failWhen("FROM rooms WHERE type = 'group' AND lower(btrim(name))");
    await expectNoRoom();
  });
});
