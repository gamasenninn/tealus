/**
 * 文字起こしの版を積む (リファクタリングループ 4、11-30)。
 * ★ 以前は 3 か所 (手直し・やり直し・機械の文字起こし) が「MAX を読んで +1 して INSERT」を別々の 2 回で書いていて、
 *   同時に来ると同じ版が 2 つできうる (版に一意の決まりが無い)。1 か所で、音声の投稿を掴んでから積む
 */
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { insertTranscriptionVersion } from '../../src/services/transcriptionVersions.mts';

describe('insertTranscriptionVersion', () => {
  let userId: string, messageId: string;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    const pool = getTestPool();
    userId = (await createTestUser({ login_id: 'EMP7001', display_name: '話した人' })).user.id;
    const roomId = (await pool.query(`INSERT INTO rooms (name, type, created_by) VALUES ('部屋', 'group', $1) RETURNING id`, [userId])).rows[0].id;
    messageId = (await pool.query(`INSERT INTO messages (room_id, sender_id, type) VALUES ($1, $2, 'voice') RETURNING id`, [roomId, userId])).rows[0].id;
  });

  test('版が無ければ 1、あれば次', async () => {
    const a = await insertTranscriptionVersion(messageId, { status: 'pending', editedBy: userId });
    expect(a.version).toBe(1);
    const b = await insertTranscriptionVersion(messageId, { status: 'done', editedBy: userId, rawText: '生', formattedText: '整' });
    expect(b).toEqual(expect.objectContaining({ message_id: messageId, version: 2, raw_text: '生', formatted_text: '整', status: 'done' }));
  });

  test('同時に積んでも版は重ならない', async () => {
    const rows = await Promise.all(Array.from({ length: 6 }, () => insertTranscriptionVersion(messageId, { status: 'pending', editedBy: userId })));
    expect(rows.map((r) => r.version).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
