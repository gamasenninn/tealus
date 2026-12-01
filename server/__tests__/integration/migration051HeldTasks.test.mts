/**
 * 051 (保留を区分に) は、v0.13.0 の DB に状態 held のタスクがあっても流れる (2026-12-01、v0.14.0 を出す前に見つけた)
 *
 * ★ 以前の 051 は区分の決まり (CHECK) を外す前に held を区分へ移したので、held のタスクが 1 件でもあると
 *   「tasks_section_check に反する」で止まった。本家の DB には held が無く通っていたので気づかなかった
 *   (release-checklist 3.5「前のタグの環境から上げる道を、実物でなぞる」で拾った)
 * ★ ここでは試験の DB の tasks を v0.13.0 の決まりに戻し、held の行を入れてから 051 をそのまま流す。最後は今の決まりに戻る
 */
import fs from 'node:fs';
import path from 'node:path';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

const SQL_051 = fs.readFileSync(path.join(import.meta.dirname, '../../src/db/migrations/051_tasks_held_section.sql'), 'utf8');

describe('051 を v0.13.0 の DB に流す', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(async () => { await cleanTestDb(); });

  it('★ 状態 held のタスクがあっても止まらず、区分の保留 (held_at つき) へ移る', async () => {
    const pool = getTestPool();
    const owner = (await createTestUser({ login_id: 'EMP051', display_name: '持ち主' })).user.id;
    // v0.13.0 (047) の決まりに戻す
    await pool.query(`ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_section_check`);
    await pool.query(`ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check`);
    await pool.query(`ALTER TABLE tasks ADD CONSTRAINT tasks_section_check CHECK (section IN ('decide', 'do', 'waiting', 'later'))`);
    await pool.query(`ALTER TABLE tasks ADD CONSTRAINT tasks_status_check CHECK (status IN ('open', 'done', 'held'))`);
    await pool.query(`INSERT INTO tasks (owner_id, title, section, status) VALUES ($1, '保留だったもの', 'do', 'held'), ($1, 'ふつう', 'decide', 'open')`, [owner]);

    await pool.query(SQL_051);

    const rows = (await pool.query(`SELECT title, section, status, held_at IS NOT NULL AS has_held_at FROM tasks ORDER BY title`)).rows;
    expect(rows).toEqual([
      { title: 'ふつう', section: 'decide', status: 'open', has_held_at: false },
      { title: '保留だったもの', section: 'held', status: 'open', has_held_at: true },
    ]);
    // 今の決まりに戻っている (held の区分は入る・held の状態は入らない)
    await expect(pool.query(`INSERT INTO tasks (owner_id, title, section, status) VALUES ($1, 'x', 'held', 'open')`, [owner])).resolves.toBeTruthy();
    await expect(pool.query(`INSERT INTO tasks (owner_id, title, section, status) VALUES ($1, 'y', 'do', 'held')`, [owner])).rejects.toThrow(/tasks_status_check/);
  });
});
