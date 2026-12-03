/**
 * 画面の端から端のテスト (e2e) 用に、本体を起こす (2026-12-03、製品評価の再評価の 2 の続き)。
 * Playwright の webServer から呼ばれる。DB は呼ぶ側が用意する (CI は使い捨ての Postgres、手元は使い捨てのコンテナ)。
 *
 * ★ 本番に当たらないように:
 *   - 作業場所を e2e/ にする (本体は作業場所の .env を読むので、server/.env = 本番の設定を読まない)
 *   - DB の名前が e2e で始まらなければ起動を断る
 *   - HOME・MEDIA_ROOT を一時フォルダにする (~/.tealus の本番の設定や受け箱に触れない)
 * ★ 画面は client/dist を配る。CI では先にビルドしておく (手元は今の dist をそのまま使う)
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const DB_NAME = process.env.DB_NAME ?? '';
if (!/^e2e/.test(DB_NAME)) {
  console.error(`[e2e] DB_NAME が e2e で始まりません (${DB_NAME || '空'})。本番や試験の DB に当てないため止めます`);
  process.exit(1);
}

const home = mkdtempSync(path.join(tmpdir(), 'tealus-e2e-'));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PORT: process.env.E2E_PORT ?? '3398',
  JWT_SECRET: randomBytes(32).toString('hex'),
  MEDIA_ROOT: path.join(home, 'media'),
  TEALUS_LOG_DIR: path.join(home, 'logs'),   // ★ 本番の server/logs に書かない (12-03 に手元で流したとき 237 行混ざった)
  HOME: home,
  USERPROFILE: home,
};
// ★ 外へ出る設定は渡さない (文字起こし・LINE・プッシュの鍵など。CI には元から無いが、手元の環境から漏れないように)
for (const k of Object.keys(env)) {
  if (/^(OPENAI|GEMINI|LINE_|VAPID_|AIVIS|ANTHROPIC|WEBHOOK)/.test(k)) delete env[k];
}

execFileSync('node', [path.join(ROOT, 'server/src/db/migrate.mts')], { cwd: import.meta.dirname, env, stdio: 'inherit' });
const child = spawn('node', [path.join(ROOT, 'server/src/app.mts')], { cwd: import.meta.dirname, env, stdio: 'inherit' });
const stop = () => { child.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code) => process.exit(code ?? 1));
