/**
 * 試験 DB の道具は、つないだ先が試験用の DB かを確かめてから消す (構造的なレビュー 2-3 ②、2026-12-02)
 *
 * ★ setupTestDb は全表を DROP し、cleanTestDb は TRUNCATE する。つなぐ先は .env.test (配られない 1 枚) で決まり、
 *   無い・書き間違えた機械では、どこにつないでも確かめずに消していた (アプリの既定は 5432 / tealus = 本番)
 * ★ 名前に test を含む DB だけを消す (手元も CI も tealus_test)
 */
import { assertTestDatabase, getTestPool, closeTestDb } from '../helpers/db.mts';

const fake = (db: string) => ({ query: async () => ({ rows: [{ db }] }) });

describe('試験 DB の道具は、試験用の DB にしか触らない', () => {
  afterAll(async () => { await closeTestDb(); });

  it('★ 本番の名前 (tealus) なら消す前に止まる', async () => {
    await expect(assertTestDatabase(fake('tealus'))).rejects.toThrow(/試験用の DB ではありません/);
  });

  it('試験用の名前なら通る', async () => {
    await expect(assertTestDatabase(fake('tealus_test'))).resolves.toBeUndefined();
  });

  it('今つないでいる DB は試験用 (この機械・CI の設定の確かめ)', async () => {
    await expect(assertTestDatabase(getTestPool())).resolves.toBeUndefined();
  });
});
