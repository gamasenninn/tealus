/**
 * HEIC の写真を添付すると、JPEG に変えて投稿される (2026-12-03 小野さん「B案ですすめよう」)
 * ★ 読む部品 (heic-decode) は差し替える。本物の HEIC での確かめは heicToJpegReal.test (見本が手に入ったら)
 */
const mockDecode = jest.fn();
jest.mock('heic-decode', () => ({ __esModule: true, default: (...a: unknown[]) => mockDecode(...a) }));

import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

const pixels = (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(180) });

describe('HEIC の添付', () => {
  let token: string, roomId: string;
  const heic = Buffer.from('fake-heic-bytes');

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    mockDecode.mockReset();
    const u = await createTestUser({ login_id: 'HEIC1' });
    token = u.token;
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`).send({ name: 'heic', member_ids: [] })).body.room.id;
  });

  const count = async () => Number((await getTestPool().query(`SELECT count(*) FROM messages WHERE room_id = $1`, [roomId])).rows[0].count);

  it('★ HEIC を送ると、JPEG の写真として投稿される (images/ に .jpg・サムネイルつき)', async () => {
    mockDecode.mockResolvedValueOnce(pixels(40, 30));
    const res = await request(app).post(`/api/rooms/${roomId}/media`).set('Authorization', `Bearer ${token}`)
      .attach('files', heic, { filename: 'IMG_0001.HEIC', contentType: 'image/heic' });
    expect(res.status).toBe(201);
    const m = res.body.media[0];
    expect(res.body.message.type).toBe('image');
    expect(m.mime_type).toBe('image/jpeg');
    expect(m.file_path).toMatch(/^images\/.+\.jpg$/);
    expect(m.file_name).toBe('IMG_0001.jpg');
    expect(m.thumbnail_path).toBeTruthy();
    expect(m.width).toBe(40);
    expect(fs.existsSync(path.join(process.env.MEDIA_ROOT!, m.file_path))).toBe(true);
  });

  it('★ 種類の札なし (application/octet-stream) で届いた .heic も写真になる', async () => {
    mockDecode.mockResolvedValueOnce(pixels(8, 8));
    const res = await request(app).post(`/api/rooms/${roomId}/media`).set('Authorization', `Bearer ${token}`)
      .attach('files', heic, { filename: 'photo.heic', contentType: 'application/octet-stream' });
    expect(res.status).toBe(201);
    expect(res.body.message.type).toBe('image');
    expect(res.body.media[0].file_path).toMatch(/^images\/.+\.jpg$/);
  });

  it('★ 変えられなければ 415 で断り、投稿は作らない (壊れた「?」を残さない)', async () => {
    mockDecode.mockRejectedValueOnce(new Error('bad'));
    const res = await request(app).post(`/api/rooms/${roomId}/media`).set('Authorization', `Bearer ${token}`)
      .attach('files', heic, { filename: 'IMG_0002.HEIC', contentType: 'image/heic' });
    expect(res.status).toBe(415);
    expect(res.body.error).toMatch(/JPEG・PNG/);
    expect(await count()).toBe(0);
  });
});
