/**
 * 口の try の外で DB が失敗しても、応答を返す・受け取ったファイルを消す (リファクタリングループ 41、12-01)
 *
 * ★ 仕組みは middleware/asyncErrors (返すのは errorHandler、ファイルを消すのは discardUploadOnFailure)。単体は __tests__/unit/asyncErrors
 * ★ 以前は応答が返らず (Express 4 は async の失敗を拾わない)、音声は受け取ったファイルが media に残った
 */
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { app } from '../../src/app.mts';
import { pool } from '../../src/db/pool.mts';
import { MEDIA_ROOT } from '../../src/middleware/upload.mts';
import { setupTestDb, cleanTestDb, closeTestDb } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('口の try の外の失敗', () => {
  const fixture = path.join(import.meta.dirname, '../fixtures/test.webm');
  let token: string;
  let roomId: string;

  beforeAll(async () => {
    await setupTestDb();
    if (!fs.existsSync(fixture)) { fs.mkdirSync(path.dirname(fixture), { recursive: true }); fs.writeFileSync(fixture, Buffer.alloc(1024, 0)); }
  });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    token = (await createTestUser({ login_id: 'EMP411', display_name: '失敗を見る人' })).token;
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`).send({ name: '失敗の部屋', member_ids: [] })).body.room.id;
  });
  afterEach(() => { jest.restoreAllMocks(); });

  let injected = 0;
  const failWhen = (needle: string) => {
    injected = 0;
    const real = pool.query.bind(pool) as (...a: unknown[]) => unknown;
    jest.spyOn(pool, 'query').mockImplementation(((...a: unknown[]) => {
      if (typeof a[0] === 'string' && a[0].includes(needle)) { injected++; return Promise.reject(new Error('DB が落ちた')); }
      return real(...a);
    }) as never);
  };

  it('★ スタンプの生成: 部屋の確かめで失敗 → 500 (以前は応答なし)', async () => {
    failWhen('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2');
    const res = await request(app).post('/api/stamps/generate').set('Authorization', `Bearer ${token}`)
      .timeout(3000).send({ prompt: 'ねこ', room_id: roomId });
    expect(injected).toBe(1);   // 差し込んだ失敗が効いた (SQL の文が変わったら、ここで気づく)
    expect(res.status).toBe(500);
    expect(res.body.error).toBeTruthy();
  });

  it('★ 音声: 返信先の確かめで失敗 → 500 で、受け取ったファイルを消す', async () => {
    const voicesDir = path.join(MEDIA_ROOT, 'voices');
    const before = new Set(fs.existsSync(voicesDir) ? fs.readdirSync(voicesDir) : []);
    failWhen('SELECT 1 FROM messages WHERE id = $1 AND room_id = $2');
    const res = await request(app).post(`/api/rooms/${roomId}/voice`).set('Authorization', `Bearer ${token}`)
      .timeout(3000).field('reply_to', '00000000-0000-4000-8000-000000000001').attach('voice', fixture);
    expect(injected).toBe(1);   // 差し込んだ失敗が効いた (SQL の文が変わったら、ここで気づく)
    expect(res.status).toBe(500);
    await new Promise((r) => setTimeout(r, 100));
    const left = (fs.existsSync(voicesDir) ? fs.readdirSync(voicesDir) : []).filter((f) => !before.has(f));
    expect(left).toEqual([]);
  });
});
