/**
 * Test database helper
 * Provides setup/teardown for test database.
 */
import { Pool } from 'pg';
import { migrate } from '../../src/db/migrate.mts';

let pool: Pool | null = null;

/**
 * Get or create the test database pool
 */
/**
 * #673 RLS (docs/17 §7): テストの道具 (表を消す・migrate・見本を入れる) は表の持ち主で動く。
 * 本体 (src/db/pool.mts) は DB_USER = 読み書きだけの口座。DB_OWNER_USER が無ければ今までどおり 1 つの口座
 */
function ownerConfig() {
  const owner = process.env.DB_OWNER_USER;
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5433'),
    database: process.env.DB_NAME || 'tealus_test',
    user: owner || process.env.DB_USER || 'tealus_test',
    password: owner ? process.env.DB_OWNER_PASSWORD : (process.env.DB_PASSWORD || 'tealus_test'),
  };
}

export function getTestPool(): Pool {
  if (!pool) {
    pool = new Pool(ownerConfig());
  }
  return pool;
}

/**
 * ★ 消す前に、つないだ先が試験用の DB かを確かめる (構造的なレビュー 2-3 ②、2026-12-02)。
 *   つなぐ先は .env.test (配られない 1 枚) で決まり、無い・書き間違えた機械では確かめずに全表を消していた。
 *   名前に test を含む DB だけを消す
 */
export async function assertTestDatabase(p: { query: (sql: string) => Promise<{ rows: Array<{ db: string }> }> }): Promise<void> {
  const { rows: [r] } = await p.query('SELECT current_database() AS db');
  if (!/test/i.test(r?.db ?? '')) {
    throw new Error(`試験用の DB ではありません (${r?.db})。消さずに止めます。server/.env.test の DB_NAME / DB_PORT を確かめてください`);
  }
}

let checked = false;
async function guardedPool(): Promise<Pool> {
  const p = getTestPool();
  if (!checked) { await assertTestDatabase(p as never); checked = true; }
  return p;
}

/**
 * Run migrations on the test database
 */
export async function setupTestDb(): Promise<void> {
  const p = await guardedPool();
  // Drop all tables first (clean slate)
  await p.query(`
    DO $$ DECLARE
      r RECORD;
    BEGIN
      FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
        EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE';
      END LOOP;
    END $$;
  `);

  // ★ #406: 本番と同じ runner を使う。以前はここに「全ファイルを流す」処理を
  //   **もう 1 つ持っていた** ので、台帳も再生の経路もテストで一度も通らなかった。
  //   同じ仕事のコードを 2 か所に持つと、片方だけが壊れていても気づけない。
  const owner = process.env.DB_OWNER_USER;
  const app = process.env.DB_USER;
  const grantTo = owner && app && app !== owner
    ? [app, process.env.DB_SYSTEM_USER].filter((r): r is string => !!r) : undefined;
  const grantAgent = owner ? process.env.DB_AGENT_USER || undefined : undefined;
  await migrate(ownerConfig(), { log: () => {}, grantTo, grantAgent });
}

/**
 * Clean all data from tables (preserve schema)
 */
export async function cleanTestDb(): Promise<void> {
  const p = await guardedPool();
  await p.query(`
    TRUNCATE TABLE
      user_stamp_usage,
      stamps,
      stamp_packs,
      message_tags,
      tags,
      message_reactions,
      link_previews,
      voice_transcriptions,
      push_subscriptions,
      room_read_cursors,
      message_media,
      line_message_links,
      messages,
      room_members,
      rooms,
      users
    CASCADE;
  `);
}

/**
 * Close the test database pool
 */
export async function closeTestDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/**
 * 音声を上げた直後に裏で走る文字起こしが、状態を書き終えるまで待つ
 * (テストのダミー音声では 'error' で終わる)。
 * ★ 固定時間の待ちにしないこと。裏の 'error' がテストの書いた 'done' より後に届くと上書きされる
 *   (待ちを 0 にすると 2 回に 1 回落ちた。単独なら約 80ms で終わるので 500ms 待ちでは実際には出ていない)
 */
export async function waitTranscriptionSettled(messageId: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await getTestPool().query('SELECT status FROM voice_transcriptions WHERE message_id = $1', [messageId]);
    const status = r.rows[0]?.status;
    if (status === 'error' || status === 'done') return;
    if (Date.now() > deadline) throw new Error(`文字起こしが終わらない (status=${status})`);
    await new Promise(res => setTimeout(res, 20));
  }
}
