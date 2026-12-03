/**
 * 記録の置き場を TEALUS_LOG_DIR で変えられる (2026-12-03)
 * ★ 画面の端から端のテスト (e2e/) を手元で流したとき、使い捨ての本体の記録が本番の server/logs に 237 行混ざった。
 *   jest は jest.setupAfterEnv で出力を潰しているが、別プロセスで起こす本体 (e2e・試しの起動) には効かない
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('logger の置き場', () => {
  it('★ TEALUS_LOG_DIR があれば、そこに書く', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tealus-logdir-'));
    const logger = path.join(import.meta.dirname, '../../src/utils/logger.mts').replace(/\\/g, '/');
    execFileSync('node', ['--input-type=module', '-e',
      `const { logger } = await import('file:///${logger}'); logger.info('logdir-test'); setTimeout(() => process.exit(0), 300);`],
      { env: { ...process.env, TEALUS_LOG_DIR: dir, LOG_LEVEL: 'info' }, stdio: 'ignore' });
    const files = fs.readdirSync(dir).filter((f) => f.startsWith('tealus-server-'));
    expect(files.length).toBe(1);
    expect(fs.readFileSync(path.join(dir, files[0]), 'utf8')).toContain('logdir-test');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
