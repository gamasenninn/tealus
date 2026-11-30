/**
 * トリガーと見張りの共通の引き方 (リファクタリングループ 13、11-30)。
 * ★ 以前は「印つきの最新の投稿」を LIKE '%印%' で引いていて、設定の id に _ や % があると別の id の印にも当たった
 *   (見張りの「部屋が静か」は position で引いていて、そちらが正しかった)
 */
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { lastPostWithMark, resolveActiveSender } from '../../src/services/autoPostLookup.mts';

describe('autoPostLookup', () => {
  let userId: string, roomId: string;
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const pool = getTestPool();
    userId = (await createTestUser({ login_id: 'EMP7301', display_name: '名義' })).user.id;
    roomId = (await pool.query(`INSERT INTO rooms (name, type, created_by) VALUES ('部屋', 'group', $1) RETURNING id`, [userId])).rows[0].id;
  });
  const post = (content: string, at: string) => getTestPool().query(
    `INSERT INTO messages (room_id, sender_id, type, content, created_at) VALUES ($1, $2, 'text', $3, $4)`, [roomId, userId, content, at]);

  test('印の付いた最新の投稿を返す・無ければ null', async () => {
    expect(await lastPostWithMark(roomId, userId, '— 印 (a)')).toBeNull();
    await post('古い\n— 印 (a)', '2026-11-01T00:00:00Z');
    await post('新しい\n— 印 (a)', '2026-11-02T00:00:00Z');
    await post('別\n— 印 (b)', '2026-11-03T00:00:00Z');
    const r = await lastPostWithMark(roomId, userId, '— 印 (a)');
    expect(r?.content).toBe('新しい\n— 印 (a)');
  });

  test('印の中の _ や % を文字として扱う (別の id の印に当たらない)', async () => {
    await post('x\n— 印 (morning-a)', '2026-11-05T00:00:00Z');
    expect(await lastPostWithMark(roomId, userId, '— 印 (morning_a)')).toBeNull();
    expect(await lastPostWithMark(roomId, userId, '— 印 (%)')).toBeNull();
  });

  test('消した投稿は数えない', async () => {
    await post('x\n— 印 (a)', '2026-11-05T00:00:00Z');
    await getTestPool().query('UPDATE messages SET is_deleted = true WHERE room_id = $1', [roomId]);
    expect(await lastPostWithMark(roomId, userId, '— 印 (a)')).toBeNull();
  });

  test('名義は有効な人だけ', async () => {
    expect((await resolveActiveSender(userId))?.display_name).toBe('名義');
    await getTestPool().query('UPDATE users SET is_active = false WHERE id = $1', [userId]);
    expect(await resolveActiveSender(userId)).toBeNull();
  });
});
