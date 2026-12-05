/**
 * #673 RLS (docs/17 §3.3): 「要求の中・利用者なし」で鍵のある表に当たったら、記録に警告を出す (2026-12-03 見直し A-1)
 *
 * ★ 12-02 17:21 に RLS を効かせてから、LINE の投稿 (約 1 日) と /media の判定 (#601) が「誰でもない」で流れて黙って効かなかった。
 *   どちらも記録には debug でしか出ず、本番の既定 (info) では見えなかった。
 * ★ 認証の前に users を読むのは正しい (鍵が無い表) ので鳴らさない。鳴らすのは鍵のある表と、利用者なしで接続を借りる (= トランザクション) とき。
 *   同じ形は 1 回だけ (記録を埋めない)
 * RLS_CONTEXT=1 のときだけ意味がある (無ければ飛ばす)
 */
import { setupTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { pool, RLS_TABLES } from '../../src/db/pool.mts';
import { runInRequest } from '../../src/db/userContext.mts';
import { logger } from '../../src/utils/logger.mts';

const on = process.env.RLS_CONTEXT === '1';
const d = on ? describe : describe.skip;

d('RLS: 要求の中・利用者なしで鍵のある表に当たったら警告する', () => {
  let warn: jest.SpyInstance;
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await closeTestDb(); });
  beforeEach(() => { warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger); });
  afterEach(() => { warn.mockRestore(); });

  const rlsWarns = () => warn.mock.calls.filter((c) => String(c[0]).includes('[rls]'));

  it('★ 鍵のある表 (messages) を読むと警告が 1 回出る。同じ形の 2 回目は出ない', async () => {
    await runInRequest(() => pool.query('SELECT id FROM messages WHERE id = $1 /* warn-test-1 */', ['00000000-0000-0000-0000-000000000000']));
    await runInRequest(() => pool.query('SELECT id FROM messages WHERE id = $1 /* warn-test-1 */', ['00000000-0000-0000-0000-000000000000']));
    expect(rlsWarns()).toHaveLength(1);
    expect(String(rlsWarns()[0][0])).toContain('messages');
  });

  it('認証の前に users を読むのは鳴らさない (鍵が無い表)', async () => {
    await runInRequest(() => pool.query('SELECT id FROM users WHERE login_id = $1 /* warn-test-2 */', ['nobody']));
    expect(rlsWarns()).toHaveLength(0);
  });

  it('★ 改善ループ 148: 鍵が無い表だけの文は debug にも書かない (認証のたびの users の 1 文が、本番の記録の半分 = 1 日 3 万行を埋めていた)', async () => {
    const debug = jest.spyOn(logger, 'debug').mockImplementation(() => logger);
    // 前のテストの分が残っていることがある (CI で 2 行拾った) ので、このテストの文だけを数える
    const mine = () => debug.mock.calls.filter((c) => String(c[0]).includes('[rls]') && String(c[0]).includes('warn-test-5'));
    try {
      await runInRequest(() => pool.query('SELECT id FROM users WHERE login_id = $1 /* warn-test-5 */', ['nobody']));
      expect(mine()).toHaveLength(0);
      await runInRequest(() => pool.query('SELECT id FROM messages WHERE id = $1 /* warn-test-5 */', ['00000000-0000-0000-0000-000000000000']));
      expect(mine()).toHaveLength(1);
    } finally { debug.mockRestore(); }
  });

  it('★ 利用者なしで接続を借りる (トランザクション) と警告が出る (LINE の投稿はこの形だった)', async () => {
    const client = await runInRequest(() => pool.connect());
    client.release();
    expect(rlsWarns().length).toBeGreaterThanOrEqual(1);
  });

  it('要求の外 (人のいない仕事) や利用者のいる要求では鳴らさない', async () => {
    await pool.query('SELECT id FROM messages LIMIT 1 /* warn-test-4 */');
    expect(rlsWarns()).toHaveLength(0);
  });

  it('★ 鍵のある表の一覧は DB の実物と同じ (migration で足したら落ちる)', async () => {
    const { rows } = await getTestPool().query<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relrowsecurity AND relnamespace = 'public'::regnamespace ORDER BY relname`);
    expect([...RLS_TABLES].sort()).toEqual(rows.map((r) => r.relname));
  });
});
