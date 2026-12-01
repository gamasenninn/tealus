/**
 * 消した投稿をもう一度消しても、知らせ直さない (リファクタリングループ 37、12-01)
 *
 * ★ DELETE は「もう消えているか」を見ずに UPDATE し、そのたびに更新時刻を進め、
 *   部屋へ message:deleted を流し、webhook (AI の側) へ message.deleted を送り直していた。
 *   2 つの画面から同時に消す・送り直しで同じ DELETE が 2 回来る、で起きる
 * ★ 2 回目も 200 (消えている、は頼まれた結果と同じ)。本文の退避は 1 回目のまま
 */
const fired: unknown[][] = [];
jest.mock('../../src/services/webhook.mts', () => ({ ...jest.requireActual('../../src/services/webhook.mts'), fireWebhooks: jest.fn((...a: unknown[]) => { fired.push(a); }) }));

import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('消した投稿をもう一度消す', () => {
  let token: string;
  let roomId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    fired.length = 0;
    const u1 = await createTestUser({ login_id: 'EMP371', display_name: '消す人' });
    const u2 = await createTestUser({ login_id: 'EMP372', display_name: '見る人' });
    token = u1.token;
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`)
      .send({ name: '消す部屋', member_ids: [u2.user.id] })).body.room.id;
  });

  const del = (id: string) => request(app).delete(`/api/rooms/${roomId}/messages/${id}`).set('Authorization', `Bearer ${token}`);

  it('★ 2 回目も 200 だが、webhook は 1 回だけ・更新時刻は 1 回目のまま', async () => {
    const id = (await request(app).post(`/api/rooms/${roomId}/messages`).set('Authorization', `Bearer ${token}`)
      .send({ content: '消すもの' })).body.message.id as string;

    expect((await del(id)).status).toBe(200);
    const after1 = (await getTestPool().query<{ updated_at: Date }>('SELECT updated_at FROM messages WHERE id = $1', [id])).rows[0].updated_at;
    const deletedWebhooks = () => fired.filter((a) => a[0] === 'message.deleted');
    expect(deletedWebhooks()).toHaveLength(1);

    await new Promise((r) => setTimeout(r, 20));
    expect((await del(id)).status).toBe(200);
    const after2 = (await getTestPool().query<{ updated_at: Date }>('SELECT updated_at FROM messages WHERE id = $1', [id])).rows[0].updated_at;
    expect(after2.getTime()).toBe(after1.getTime());
    expect(deletedWebhooks()).toHaveLength(1);

    const saved = await getTestPool().query('SELECT content FROM deleted_message_contents WHERE message_id = $1', [id]);
    expect(saved.rows).toEqual([{ content: '消すもの' }]);
  });

  it('★ 同時に 2 本来ても、webhook は 1 回・退避は 1 行 (見直しの任意)', async () => {
    const id = (await request(app).post(`/api/rooms/${roomId}/messages`).set('Authorization', `Bearer ${token}`)
      .send({ content: '同時に消す' })).body.message.id as string;
    const [a, b] = await Promise.all([del(id), del(id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(fired.filter((x) => x[0] === 'message.deleted')).toHaveLength(1);
    const saved = await getTestPool().query('SELECT content FROM deleted_message_contents WHERE message_id = $1', [id]);
    expect(saved.rows).toEqual([{ content: '同時に消す' }]);
  });
});
