/**
 * DB の取引の共通部分 (リファクタリングループ 29、12-01)。本物の DB は使わない (接続の偽物を渡す)
 */
import { jest } from '@jest/globals';
import { logger } from '../../src/utils/logger.mts';
import { withTransaction } from '../../src/db/transaction.mts';

function fakeSource(failOn?: string, rollbackFails = false) {
  const calls: string[] = [];
  const client = {
    query: jest.fn(async (sql: string) => {
      calls.push(sql);
      if (sql === 'ROLLBACK' && rollbackFails) throw new Error('接続が切れた');
      if (failOn && sql.includes(failOn)) throw new Error('元のエラー');
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  return { calls, client, source: { connect: async () => client as never } };
}

describe('withTransaction', () => {
  beforeEach(() => { jest.spyOn(logger, 'error').mockImplementation(() => logger); });
  afterEach(() => { jest.restoreAllMocks(); });

  it('BEGIN → 中身 → COMMIT で、中身の戻り値を返し、接続を返す', async () => {
    const f = fakeSource();
    const v = await withTransaction(async (c) => { await c.query('INSERT x'); return 42; }, f.source);
    expect(v).toBe(42);
    expect(f.calls).toEqual(['BEGIN', 'INSERT x', 'COMMIT']);
    expect(f.client.release).toHaveBeenCalledTimes(1);
  });

  it('中身が投げたら ROLLBACK して、元のエラーを投げる', async () => {
    const f = fakeSource('INSERT');
    await expect(withTransaction(async (c) => { await c.query('INSERT x'); }, f.source)).rejects.toThrow('元のエラー');
    expect(f.calls).toEqual(['BEGIN', 'INSERT x', 'ROLLBACK']);
    expect(f.client.release).toHaveBeenCalledTimes(1);
  });

  it('★ ROLLBACK 自体が失敗しても、元のエラーを投げる (ROLLBACK の失敗は記録だけ)', async () => {
    const f = fakeSource('INSERT', true);
    await expect(withTransaction(async (c) => { await c.query('INSERT x'); }, f.source)).rejects.toThrow('元のエラー');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('ROLLBACK に失敗'));
    expect(f.client.release).toHaveBeenCalledTimes(1);
  });
});
