/**
 * #673 RLS (docs/17 §7): RLS が本当に効いているかを、コードの確かめを通らずに測る。
 * 「口で確かめを書き忘れた」と同じ形 = 部屋で絞らない SELECT を、メンバーでない人として流す。
 * RLS_CONTEXT=1 で流したときだけ意味がある (無ければ飛ばす)
 */
import pg from 'pg';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { pool } from '../../src/db/pool.mts';
import { runAsUser } from '../../src/db/userContext.mts';
import { app } from '../../src/app.mts';

const on = process.env.RLS_CONTEXT === '1';
const d = on ? describe : describe.skip;

d('RLS: 部屋のメンバーでない人には、DB が行を見せない (#673)', () => {
  let a: Awaited<ReturnType<typeof createTestUser>>;
  let b: Awaited<ReturnType<typeof createTestUser>>;
  let roomId: string;

  beforeAll(async () => {
    await setupTestDb();
    expect(process.env.DB_PORT).toBe('5433');
    await cleanTestDb();
    a = await createTestUser({ display_name: 'A' });
    b = await createTestUser({ display_name: 'B' });
    const owner = getTestPool();
    const { rows: [room] } = await owner.query<{ id: string }>(
      `INSERT INTO rooms (type, name, created_by) VALUES ('group', 'Aだけの部屋', $1) RETURNING id`, [a.user.id]);
    roomId = room.id;
    await owner.query(`INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, 'admin')`, [roomId, a.user.id]);
    await owner.query(`INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'ひみつ')`, [roomId, a.user.id]);
  });

  afterAll(async () => { await closeTestDb(); });

  it('メンバー (A) は読める', async () => {
    const r = await runAsUser(a.user.id, () => pool.query('SELECT content FROM messages WHERE room_id = $1', [roomId]));
    expect(r.rows.map((x) => x.content)).toEqual(['ひみつ']);
  });

  it('★ メンバーでない (B) には、部屋で絞らない SELECT でも 0 行 (確かめの書き忘れを DB が止める)', async () => {
    const msgs = await runAsUser(b.user.id, () => pool.query('SELECT content FROM messages'));
    const mems = await runAsUser(b.user.id, () => pool.query('SELECT user_id FROM room_members'));
    expect(msgs.rows).toEqual([]);
    expect(mems.rows).toEqual([]);
  });

  it('★ 誰でもない (本体用の口座・利用者なし = 認証の前の口) には、公開済みのお知らせも含めて何も見えない (#674)', async () => {
    // 12-02 本番の切り替えで、利用者なしの本体用の口座から公開済みのお知らせ 381 件が見えた (「ゲストでない」の確かめが、役割なし = NULL を通していた)
    const owner = getTestPool();
    const { rows: [ann] } = await owner.query<{ id: string }>(
      `INSERT INTO rooms (type, name, created_by, is_announcement) VALUES ('group', 'お知らせ', $1, true) RETURNING id`, [a.user.id]);
    await owner.query(`INSERT INTO room_members (room_id, user_id, role) VALUES ($1, $2, 'admin')`, [ann.id, a.user.id]);
    await owner.query(`INSERT INTO messages (room_id, sender_id, content, is_published) VALUES ($1, $2, 'みんなへ', true)`, [ann.id, a.user.id]);
    const c = new pg.Client({
      host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5433'), database: process.env.DB_NAME || 'tealus_test',
      user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    });
    await c.connect();
    try {
      for (const t of ['messages', 'rooms', 'room_members']) {
        const r = await c.query(`SELECT 1 FROM ${t}`);
        expect({ t, n: r.rowCount }).toEqual({ t, n: 0 });
      }
    } finally { await c.end(); }
    // 社員にはお知らせが見える (変わらない)
    const seen = await runAsUser(b.user.id, () => pool.query(`SELECT content FROM messages WHERE room_id = $1`, [ann.id]));
    expect(seen.rows.map((x) => x.content)).toEqual(['みんなへ']);
    await owner.query('DELETE FROM rooms WHERE id = $1', [ann.id]);
  });

  it('人のいない仕事 (文脈なし) は system の口座で全部読める', async () => {
    const r = await pool.query('SELECT content FROM messages WHERE room_id = $1', [roomId]);
    expect(r.rows).toHaveLength(1);
  });

  it('取引 (connect) でも B は 0 行。返した接続に B が残らない', async () => {
    const n = await runAsUser(b.user.id, async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await c.query('SELECT 1 FROM messages');
        await c.query('COMMIT');
        return r.rowCount;
      } finally { c.release(); }
    });
    expect(n).toBe(0);
    const left = await runAsUser(a.user.id, () => pool.query("SELECT current_setting('app.current_user_id', true) AS u"));
    expect(left.rows[0].u).toBe(a.user.id);
  });

  // ★ 12-03 見直し A-6 (12-15 に実物で確かめた): 取引を開いたまま返すと、返すときの「利用者を消す」set_config が
  //   その取引の中で走り、あとで取引が戻ると消した値も戻る (session の set_config も取引に従う)。今は呼び手が全部 COMMIT / ROLLBACK
  //   しているので起きないが、1 か所でも忘れると次に借りた人に前の人の取引が残る → 返す前に必ず ROLLBACK する
  it('★ 取引を開いたまま返しても、次に同じ接続を借りた人には前の取引が残らない (見直し A-6)', async () => {
    const pidB = await runAsUser(b.user.id, async () => {
      const c = await pool.connect();
      await c.query('BEGIN');
      const { rows: [r] } = await c.query('SELECT pg_backend_pid() AS pid');
      c.release();   // ★ わざと COMMIT も ROLLBACK もしない (呼び手の書き忘れ)
      return r.pid as number;
    });
    await new Promise((r) => setTimeout(r, 50));   // 返す処理 (消す → 束に戻す) が終わるのを待つ
    const seen = await runAsUser(a.user.id, async () => {
      const c = await pool.connect();
      try {
        const { rows: [r] } = await c.query(
          "SELECT pg_backend_pid() AS pid, (SELECT state FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS st, now() = statement_timestamp() AS fresh");
        return r as { pid: number; fresh: boolean };
      } finally { c.release(); }
    });
    expect(seen.pid).toBe(pidB);       // 同じ接続を借りた (束は最後に返したものから貸す)
    expect(seen.fresh).toBe(true);     // 前の取引の中ではない (取引の中なら now() は取引の始まりの時刻)
  });

  it('★ 書き込み: B は A の部屋に投稿できない・A の投稿を直せない・消せない・自分を足せない (DB が止める)', async () => {
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'のっとり')`, [roomId, b.user.id]))).rejects.toThrow(/row-level security/);
    // A の名前で書くのも止まる (なりすまし)
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'なりすまし')`, [roomId, a.user.id]))).rejects.toThrow(/row-level security/);
    const upd = await runAsUser(b.user.id, () => pool.query(`UPDATE messages SET content = 'かきかえ' WHERE room_id = $1`, [roomId]));
    expect(upd.rowCount).toBe(0);
    const del = await runAsUser(b.user.id, () => pool.query(`DELETE FROM messages WHERE room_id = $1`, [roomId]));
    expect(del.rowCount).toBe(0);
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)`, [roomId, b.user.id]))).rejects.toThrow(/row-level security/);
    const kick = await runAsUser(b.user.id, () => pool.query(`DELETE FROM room_members WHERE room_id = $1`, [roomId]));
    expect(kick.rowCount).toBe(0);
    // 中身は元のまま
    const r = await pool.query('SELECT content FROM messages WHERE room_id = $1', [roomId]);
    expect(r.rows.map((x) => x.content)).toEqual(['ひみつ']);
  });

  it('書き込み: A は自分の部屋に自分の名前で投稿できる', async () => {
    const r = await runAsUser(a.user.id, () => pool.query(
      `INSERT INTO messages (room_id, sender_id, content) VALUES ($1, $2, 'ふつう') RETURNING id`, [roomId, a.user.id]));
    expect(r.rowCount).toBe(1);
    await pool.query('DELETE FROM messages WHERE id = $1', [r.rows[0].id]);
  });

  it('★ ぶら下がる表: B には A の部屋の文字起こし・リアクション・A のタスクが見えず、書けない', async () => {
    const owner = getTestPool();
    const { rows: [m] } = await owner.query<{ id: string }>(`SELECT id FROM messages WHERE room_id = $1 LIMIT 1`, [roomId]);
    await owner.query(`INSERT INTO voice_transcriptions (message_id, raw_text) VALUES ($1, 'ひみつの声')`, [m.id]);
    await owner.query(`INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, '👍')`, [m.id, a.user.id]);
    await owner.query(`INSERT INTO tasks (owner_id, title) VALUES ($1, 'Aのひみつのやること')`, [a.user.id]);

    for (const sql of [
      'SELECT 1 FROM voice_transcriptions', 'SELECT 1 FROM message_reactions', 'SELECT 1 FROM tasks',
    ]) {
      const r = await runAsUser(b.user.id, () => pool.query(sql));
      expect({ sql, n: r.rowCount }).toEqual({ sql, n: 0 });
    }
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, '👎')`, [m.id, b.user.id]))).rejects.toThrow(/row-level security/);
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO voice_transcriptions (message_id, raw_text) VALUES ($1, 'かきかえ')`, [m.id]))).rejects.toThrow(/row-level security/);
    const upd = await runAsUser(b.user.id, () => pool.query(`UPDATE tasks SET title = 'のっとり'`));
    expect(upd.rowCount).toBe(0);

    // A には見える
    const seen = await runAsUser(a.user.id, () => pool.query('SELECT raw_text FROM voice_transcriptions'));
    expect(seen.rows.map((x) => x.raw_text)).toEqual(['ひみつの声']);
    const tasks = await runAsUser(a.user.id, () => pool.query('SELECT title FROM tasks'));
    expect(tasks.rows.map((x) => x.title)).toEqual(['Aのひみつのやること']);
  });

  it('★ 残りの表: B には A の部屋そのもの・A の固定した指示・A のプッシュの宛先が見えず、書き換えられない', async () => {
    const owner = getTestPool();
    await owner.query(`INSERT INTO prompt_pins (user_id, room_id, content) VALUES ($1, $2, 'Aの指示')`, [a.user.id, roomId]);
    await owner.query(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh_key, auth_key) VALUES ($1, 'https://example.invalid/a', 'k', 'a')`, [a.user.id]);
    for (const sql of ['SELECT 1 FROM rooms', 'SELECT 1 FROM prompt_pins', 'SELECT 1 FROM push_subscriptions']) {
      const r = await runAsUser(b.user.id, () => pool.query(sql));
      expect({ sql, n: r.rowCount }).toEqual({ sql, n: 0 });
    }
    const ren = await runAsUser(b.user.id, () => pool.query(`UPDATE rooms SET name = 'のっとり' WHERE id = $1`, [roomId]));
    expect(ren.rowCount).toBe(0);
    await expect(runAsUser(b.user.id, () => pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh_key, auth_key) VALUES ($1, 'https://example.invalid/b', 'k', 'a')`, [a.user.id]))).rejects.toThrow(/row-level security/);
    const mine = await runAsUser(a.user.id, () => pool.query('SELECT name FROM rooms'));
    expect(mine.rows.map((x) => x.name)).toEqual(['Aだけの部屋']);
  });

  it('REST でも: B が A の部屋の投稿一覧を叩くと、中身は返らない', async () => {
    const res = await request(app).get(`/api/rooms/${roomId}/messages`).set('Authorization', `Bearer ${b.token}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toContain('ひみつ');
  });
});
