/**
 * #673 RLS (docs/17): LINE から来た便が投稿できること (2026-12-03 本番で止まっていた)
 *
 * ★ 12-02 17:21 に本番で RLS を効かせたあと、LINE から来た便が 1 件も投稿できなかった
 *   (12-03 14:25 の画像 25 枚が 3 束とも「new row violates row-level security policy for table "messages"」)。
 *   LINE の口 (routes/line.mts の webhook) は要求の中なのに利用者が無い = 「誰でもない」で DB に書きに行っていた。
 * ★ 既存の LINE のテストは dispatchEvent を要求の外 (= 人のいない仕事の口座) から呼んでいたので、RLS ありの CI でも通っていた。
 *   ここは webhook と同じ「要求の中・利用者なし」(runInRequest) から呼ぶ
 * RLS_CONTEXT=1 のときだけ意味がある (無ければ飛ばす)
 */
const mockFetchContent = jest.fn();
const mockSaveContent = jest.fn();
jest.mock('../../src/services/lineBridge.mts', () => ({
  fetchLineContent: (...a: unknown[]) => mockFetchContent(...a),
  fetchLineStickerImage: jest.fn(),
  saveLineContentToFile: (...a: unknown[]) => mockSaveContent(...a),
}));

import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { app } from '../../src/app.mts';
import { runInRequest } from '../../src/db/userContext.mts';
import { dispatchEvent, flushLineImageSets } from '../../src/routes/line.mts';

const on = process.env.RLS_CONTEXT === '1';
const d = on ? describe : describe.skip;

type U = Awaited<ReturnType<typeof createTestUser>>;

d('RLS: LINE から来た便が投稿できる (webhook と同じ「要求の中・利用者なし」から)', () => {
  let owner: U, bot: U, outsider: U;
  let roomId: string;
  const GROUP = 'Cgroup-rls-line';

  beforeAll(async () => { await setupTestDb(); expect(process.env.DB_PORT).toBe('5433'); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    mockFetchContent.mockReset();
    mockSaveContent.mockReset();
    owner = await createTestUser({ login_id: 'EMP931', display_name: '持ち主' });
    bot = await createTestUser({ login_id: 'LINEBOT931', display_name: 'LINE Bridge' });
    outsider = await createTestUser({ login_id: 'EMP932', display_name: '外の人' });
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'LINE の部屋', member_ids: [bot.user.id] })).body.room.id;
  });

  const cfg = () => ({ groupToRoomMap: { [GROUP]: roomId }, botUserId: bot.user.id, skipCatalog: true, mediaRoot: 'unused', channelToken: 'test-token' });
  const rows = async (rid: string) =>
    (await getTestPool().query<{ type: string; sender_id: string; content: string }>(
      `SELECT type, sender_id, content FROM messages WHERE room_id = $1 AND sender_id = $2 ORDER BY created_at`, [rid, bot.user.id])).rows;

  it('★ 文: LINE Bridge の名前で部屋に入る', async () => {
    await runInRequest(() => dispatchEvent(
      { type: 'message', source: { type: 'group', groupId: GROUP }, message: { id: 'L1', type: 'text', text: 'LINE からこんにちは' } },
      { config: cfg() }));
    const r = await rows(roomId);
    expect(r).toHaveLength(1);
    expect(r[0].content).toContain('LINE からこんにちは');
  });

  it('★ 画像の束 (タイマーで後から投稿する): 束が 1 通で部屋に入る', async () => {
    mockFetchContent.mockResolvedValue({ buffer: Buffer.from('x'), mimeType: 'image/jpeg' });
    mockSaveContent.mockImplementation(() =>
      ({ filePath: 'x/line-images/a.jpg', relativePath: 'line-images/a.jpg', fileName: 'a.jpg', fileSize: 1, mimeType: 'image/jpeg' }));
    for (const index of [1, 2]) {
      await runInRequest(() => dispatchEvent(
        { type: 'message', source: { type: 'group', groupId: GROUP },
          message: { id: `IMG${index}`, type: 'image', imageSet: { id: 'SET-RLS', index, total: 2 } } },
        { config: cfg() }));
    }
    await flushLineImageSets();   // 揃った束が残っていれば出す (揃った時点で出ていれば 0 件)
    let r = await rows(roomId);
    for (let t = 0; t < 40 && r.length === 0; t++) { await new Promise((x) => setTimeout(x, 50)); r = await rows(roomId); }
    expect(r).toHaveLength(1);
    expect(r[0].type).toBe('image');
  });

  it('LINE Bridge が入っていない部屋には書けない (柵は外していない)', async () => {
    const other = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${outsider.token}`)
      .send({ name: 'LINE の入っていない部屋', member_ids: [] })).body.room.id;
    await runInRequest(() => dispatchEvent(
      { type: 'message', source: { type: 'group', groupId: GROUP }, message: { id: 'L2', type: 'text', text: '入れないはず' } },
      { config: { ...cfg(), groupToRoomMap: { [GROUP]: other } } })).catch(() => undefined);
    expect(await rows(other)).toHaveLength(0);
  });
});
