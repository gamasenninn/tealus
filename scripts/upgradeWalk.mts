/**
 * 前のタグの DB から、いまの main へ上げる道をなぞる (製品評価 2、2026-12-03。docs/release-checklist.md §3.5)
 *
 * 1. 使い捨ての Postgres を Docker で立てる (127.0.0.1 の別の口。★ 本番の DB には触らない)
 * 2. 前のタグの migrate で DB を作る (= そのタグで入れた採用者の DB)
 * 3. いまの main の migrate を 2 回流し、upgradeWalkJudge で判定する
 * 4. 入れ物と取り出したファイルを消す (失敗しても消す)
 *
 * ★ 口座は 1 つ (DB の持ち主) で流す = RLS を効かせていない採用者の既定の形
 * ★ .env の無い作業場所から流す (本番の server/.env を読まない)。パスワードは毎回作り、画面に出さない
 *
 * 使い方: npm run upgrade-walk                  (前のタグ = git describe --tags --abbrev=0)
 *        npm run upgrade-walk -- --from v0.13.0
 * 要るもの: Docker が動いていること・git
 */
import { execFileSync, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeWalk } from './upgradeWalkJudge.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const argFrom = process.argv.indexOf('--from');
const sh = (cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): string =>
  execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, cwd: opts.cwd ?? ROOT, env: opts.env ?? process.env }).trim();
const from = argFrom > 0 ? process.argv[argFrom + 1] : sh('git', ['describe', '--tags', '--abbrev=0']);
const NAME = 'tealus_upgrade_walk';
const PORT = '5439';
const PW = randomBytes(18).toString('base64url');
// ★ server の下に置く = node_modules (pg・dotenv) が見える。終わったら消す
const OLD = path.join(ROOT, 'server', `.upgrade-walk-${from}`);
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'tealus-upgrade-walk-'));

const migrationsAt = (ref: string): string[] =>
  sh('git', ['ls-tree', '--name-only', ref, 'server/src/db/migrations/']).split('\n').map((p) => path.basename(p)).filter((f) => f.endsWith('.sql'));
const step = (s: string) => console.log(`== ${new Date().toLocaleTimeString('ja-JP')} ${s}`);

function migrate(script: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: PORT, DB_NAME: 'tealus', DB_USER: 'tealus', DB_PASSWORD: PW };
  for (const k of ['DB_OWNER_USER', 'DB_OWNER_PASSWORD', 'DB_SYSTEM_USER', 'DB_AGENT_USER', 'RLS_CONTEXT']) delete env[k];
  try {
    return sh('node', [script], { env, cwd: CWD });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    throw new Error(`migrate が止まった (${script}):\n${err.stdout ?? ''}\n${err.stderr ?? ''}`);
  }
}

let ok = false;
try {
  const expectedNew = migrationsAt('HEAD').filter((f) => !migrationsAt(from).includes(f));
  console.log(`★ ${from} → main。新しい migration ${expectedNew.length} 本: ${expectedNew.join(', ') || '(なし)'}`);

  step('1. 使い捨ての Postgres を立てる');
  sh('docker', ['run', '-d', '--name', NAME, '-p', `127.0.0.1:${PORT}:5432`, '-e', 'POSTGRES_USER=tealus', '-e', `POSTGRES_PASSWORD=${PW}`, '-e', 'POSTGRES_DB=tealus', 'postgres:16-alpine']);
  for (let i = 0; i < 30; i++) {
    try { sh('docker', ['exec', NAME, 'pg_isready', '-U', 'tealus', '-d', 'tealus', '-h', '127.0.0.1']); break; } catch { execSync(process.platform === 'win32' ? 'ping -n 2 127.0.0.1 >NUL' : 'sleep 1'); }
  }

  step(`2. ${from} の migrate で DB を作る`);
  fs.rmSync(OLD, { recursive: true, force: true });
  fs.mkdirSync(OLD, { recursive: true });
  // ★ tar で展開しない (Windows では Git の tar が C:\ の道を読めずに止まった)。1 つずつ git show で書き出す
  for (const p of sh('git', ['ls-tree', '-r', '--name-only', from, 'server/src/db/']).split('\n')) {
    const dest = path.join(OLD, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, execFileSync('git', ['show', `${from}:${p}`], { cwd: ROOT, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }));
  }
  console.log(migrate(path.join(OLD, 'server/src/db/migrate.mts')).split('\n').slice(-1)[0]);

  step('3. いまの main の migrate (1 回目)');
  const firstOutput = migrate(path.join(ROOT, 'server/src/db/migrate.mts'));
  console.log(firstOutput);
  step('4. もう 1 回 (何も流れないはず)');
  const secondOutput = migrate(path.join(ROOT, 'server/src/db/migrate.mts'));
  console.log(secondOutput.split('\n').slice(-1)[0]);

  const r = judgeWalk({ expectedNew, firstOutput, secondOutput });
  ok = r.ok;
  console.log(ok ? `★★ 通った: ${from} の DB から main へ上がる` : `★★ 落ちた:\n- ${r.problems.join('\n- ')}`);
} catch (e) {
  console.error(`★★ 途中で止まった: ${(e as Error).message}`);
} finally {
  step('片づけ');
  try { sh('docker', ['rm', '-f', NAME]); } catch { /* 立っていない */ }
  fs.rmSync(OLD, { recursive: true, force: true });
  fs.rmSync(CWD, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
