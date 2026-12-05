/**
 * サーバのテストを RLS ありで流す (改善ループ 150、docs/05「RLS」)。
 *
 * ★ ふつうの `npm test` は口座 1 つ (RLS なし) で、RLS のテスト 36 本を飛ばす。CI は off / on を並べて流すが、
 *   手元で on を流す 1 コマンドが無く、RLS の枝の直しは push して初めて分かる形だった。
 * ★ 入れる変数は CI (.github/workflows/test.yml の「rls: on」) と同じ。もう入っている変数は上書きしない。
 * ★ 前提: テストの DB に server/scripts/rls-roles.sql を 1 回流してあること (口座 3 つ)。無ければ接続で落ちる。
 *
 * 使い方: npm run test:rls                             (全部)
 *         npm run test:rls -- --testPathPattern=rls    (絞る)
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const defaults = {
  NODE_ENV: 'test',
  DB_USER: 'tealus_app', DB_PASSWORD: 'tealus_app',
  DB_OWNER_USER: 'tealus_test', DB_OWNER_PASSWORD: 'tealus_test',
  DB_SYSTEM_USER: 'tealus_system', DB_SYSTEM_PASSWORD: 'tealus_system',
  DB_AGENT_USER: 'tealus_agent', DB_AGENT_PASSWORD: 'tealus_agent',
};
const env = { ...defaults, ...process.env, RLS_CONTEXT: '1' };
// ★ シェルを通さずに jest を起こす (通すと、--testPathPattern=a|b の | をシェルがつなぎと読む)
const jest = path.join(path.dirname(createRequire(import.meta.url).resolve('jest/package.json')), 'bin', 'jest.js');
const r = spawnSync(process.execPath, [jest, '--runInBand', '--forceExit', ...process.argv.slice(2)], { stdio: 'inherit', env });
process.exit(r.status ?? 1);
