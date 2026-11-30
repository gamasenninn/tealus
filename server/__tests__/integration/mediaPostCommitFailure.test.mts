/**
 * 写真・ファイルを保存したあと (COMMIT 後) の付随処理が失敗しても、201 を返す (リファクタリングループ 11、11-30)
 *
 * ★ 機械の口 (bot の push-file) と音声便 (改善ループ 28) は直してあったが、人のアップロード (routes/media) は
 *   付随処理が try の中に残っていて、投稿は済んでいるのに 500 を返していた (画面は「失敗」と見て送り直し、二重の便になる)
 */
import request from 'supertest';
import path from 'node:path';

jest.mock('../../src/services/postEffects.mts', () => {
  const actual = jest.requireActual('../../src/services/postEffects.mts');
  return { ...actual, announcePost: jest.fn(async () => { throw new Error('配信に失敗'); }) };
});

import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('写真・ファイル: COMMIT 後の付随処理の失敗', () => {
  const fixture = path.join(import.meta.dirname, '../fixtures/test.txt');
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => { await cleanTestDb(); });

  it('付随処理が投げても 201 を返す (投稿は 1 つだけ残る)', async () => {
    const u = await createTestUser({ login_id: 'EMP001', display_name: '田中' });
    const roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${u.token}`)
      .send({ name: '部屋', member_ids: [] })).body.room.id;
    const res = await request(app).post(`/api/rooms/${roomId}/media`).set('Authorization', `Bearer ${u.token}`).attach('files', fixture);
    expect(res.status).toBe(201);
    const n = (await getTestPool().query('SELECT count(*)::int AS n FROM messages WHERE room_id = $1', [roomId])).rows[0].n;
    expect(n).toBe(1);
  });
});
