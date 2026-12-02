/**
 * #674 agent-server 専用の口座 (12-02 小野さん A): agent-server が使う 9 表だけを読めて、書けるのは agent_contexts だけ。
 * agent-server は人の要求の外で動く (部屋をまたいで頼んだ人を確かめる) ので RLS は素通りにするが、表の権限で狭くする。
 * 全権の口座のパスワードを agent-server の .env に置かないため (AI の班が同じ PC のファイルを読める)
 * DB_AGENT_USER があるときだけ意味がある (無ければ飛ばす)
 */
import pg from 'pg';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

const on = !!process.env.DB_AGENT_USER;
const d = on ? describe : describe.skip;

d('agent-server 専用の口座 (#674)', () => {
  let agent: pg.Client;
  let roomId: string;
  let botId: string;

  beforeAll(async () => {
    await setupTestDb();
    expect(process.env.DB_PORT).toBe('5433');
    await cleanTestDb();
    const bot = await createTestUser({ login_id: 'BOT674', display_name: '機械' });
    botId = bot.user.id;
    const { rows: [r] } = await getTestPool().query<{ id: string }>(
      `INSERT INTO rooms (type, name, created_by) VALUES ('group', '部屋', $1) RETURNING id`, [botId]);
    roomId = r.id;
    await getTestPool().query(`INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)`, [roomId, botId]);
    await getTestPool().query(`INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'こんにちは')`, [roomId, botId]);
    agent = new pg.Client({
      host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5433'), database: process.env.DB_NAME || 'tealus_test',
      user: process.env.DB_AGENT_USER, password: process.env.DB_AGENT_PASSWORD,
    });
    await agent.connect();
  });

  afterAll(async () => { await agent?.end(); await closeTestDb(); });

  it('agent-server が読む 9 表は読める (RLS は素通り = 部屋をまたいで読める)', async () => {
    for (const t of ['agent_contexts', 'messages', 'message_media', 'room_members', 'users', 'dictionary_terms', 'dictionary_aliases', 'organon_sync_runs', 'schema_migrations']) {
      await expect(agent.query(`SELECT 1 FROM ${t} LIMIT 1`)).resolves.toBeDefined();
    }
    const { rows } = await agent.query('SELECT content FROM messages WHERE room_id = $1', [roomId]);
    expect(rows.map((r) => r.content)).toEqual(['こんにちは']);
  });

  it('agent_contexts は足せて直せる (sessionManager と同じ形)', async () => {
    await agent.query(`INSERT INTO agent_contexts (agent_id, room_id, workspace_path) VALUES ($1, $2, 'w')`, [botId, roomId]);
    const u = await agent.query(`UPDATE agent_contexts SET status = 'idle', last_interaction_at = NOW() WHERE agent_id = $1 AND room_id = $2`, [botId, roomId]);
    expect(u.rowCount).toBe(1);
  });

  it('ほかの表には書けない・読めない表もある', async () => {
    await expect(agent.query(`INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'x')`, [roomId, botId])).rejects.toThrow(/permission denied/);
    await expect(agent.query(`UPDATE users SET display_name = 'x'`)).rejects.toThrow(/permission denied/);
    await expect(agent.query(`DELETE FROM agent_contexts`)).rejects.toThrow(/permission denied/);
    await expect(agent.query(`SELECT 1 FROM rooms`)).rejects.toThrow(/permission denied/);
    await expect(agent.query(`SELECT 1 FROM push_subscriptions`)).rejects.toThrow(/permission denied/);
  });

  it('全権でも表を作れる口座でもない', async () => {
    const { rows: [r] } = await getTestPool().query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1`, [process.env.DB_AGENT_USER]);
    expect(r).toEqual({ rolsuper: false, rolbypassrls: true, rolcreaterole: false, rolcreatedb: false });
    await expect(agent.query(`CREATE TABLE x_agent_test (id int)`)).rejects.toThrow(/permission denied/);
  });
});
