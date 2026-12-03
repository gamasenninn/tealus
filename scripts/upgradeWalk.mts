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
 * ★ 再評価の 3 (2026-12-03): 前のタグの DB に行を入れてから上げ、上げた後も残っているかを数える
 *   (空の DB では「データがあると落ちる migration」を拾えない)
 * ★ --boot: 上げた DB で本体を起動し、/api/health が 200 かを見る。★ CI の中だけ (環境変数 CI がある時)。
 *   手元で起動すると、本体のログ (server/logs) に書き、~/.tealus の受け箱の札を本番の本体と取り合うので断る
 *
 * 使い方: npm run upgrade-walk                  (前のタグ = git describe --tags --abbrev=0)
 *        npm run upgrade-walk -- --from v0.13.0
 *        npm run upgrade-walk -- --boot        (CI だけ)
 * 要るもの: Docker が動いていること・git
 */
import { execFileSync, execSync, spawn } from 'node:child_process';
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

const BOOT = process.argv.includes('--boot');
if (BOOT && !process.env.CI) {
  console.error('★ --boot は CI の中だけです (手元では本番のログと受け箱の札に触れるため)');
  process.exit(2);
}

// ★ 前のタグの DB に入れる行。どの版にもある表・必須の列だけを使う (人 2・部屋 1・メンバー 2・投稿 2)
const SEED_SQL = `
WITH u AS (INSERT INTO users (login_id, display_name, password_hash, role) VALUES ('walk-a', 'walk A', 'x', 'user'), ('walk-b', 'walk B', 'x', 'admin') RETURNING id),
     r AS (INSERT INTO rooms (type, name) VALUES ('group', 'walk') RETURNING id),
     m AS (INSERT INTO room_members (room_id, user_id) SELECT r.id, u.id FROM r, u RETURNING room_id, user_id)
INSERT INTO messages (room_id, sender_id, type, content) SELECT room_id, user_id, 'text', 'walk' FROM m;`;
const COUNT_SQL = `
SELECT 'users=' || count(*) FROM users WHERE login_id LIKE 'walk-%'
UNION ALL SELECT 'rooms=' || count(*) FROM rooms WHERE name = 'walk'
UNION ALL SELECT 'room_members=' || count(*) FROM room_members WHERE room_id IN (SELECT id FROM rooms WHERE name = 'walk')
UNION ALL SELECT 'messages=' || count(*) FROM messages WHERE content = 'walk';`;
const psql = (sql: string) => sh('docker', ['exec', NAME, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'tealus', '-d', 'tealus', '-tAc', sql]);
const countSeed = (): Record<string, number> => {
  const out: Record<string, number> = {};
  try {
    for (const l of psql(COUNT_SQL).split('\n')) { const [k, v] = l.trim().split('='); if (k) out[k] = Number(v); }
  } catch { /* 数えられない = 空のまま返す (判定が落とす) */ }
  return out;
};

/** 上げた DB で本体を起動し、/api/health の status を返す (0 = 返事なし)。CI の中だけ呼ぶ */
async function bootAndCheckHealth(): Promise<number> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tealus-upgrade-walk-home-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env, DB_HOST: '127.0.0.1', DB_PORT: PORT, DB_NAME: 'tealus', DB_USER: 'tealus', DB_PASSWORD: PW,
    PORT: '3399', JWT_SECRET: randomBytes(32).toString('hex'), MEDIA_ROOT: path.join(home, 'media'), HOME: home, USERPROFILE: home,
  };
  for (const k of ['DB_OWNER_USER', 'DB_OWNER_PASSWORD', 'DB_SYSTEM_USER', 'DB_AGENT_USER', 'RLS_CONTEXT']) delete env[k];
  const child = spawn('node', [path.join(ROOT, 'server/src/app.mts')], { cwd: CWD, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (b: Buffer) => { tail = (tail + b.toString()).slice(-3000); };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  let status = 0;
  for (let i = 0; i < 60 && status !== 200 && child.exitCode === null; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { status = (await fetch('http://127.0.0.1:3399/api/health')).status; } catch { /* まだ上がっていない */ }
  }
  if (status !== 200) console.log(`本体の出力 (最後の部分):\n${tail}`);
  child.kill();
  fs.rmSync(home, { recursive: true, force: true });
  return status;
}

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
  // ★ 同じ名前の入れ物が既にあれば止める (片づけで他人の入れ物を消さない)
  if (sh('docker', ['ps', '-a', '--filter', `name=^/${NAME}$`, '--format', '{{.Names}}'])) {
    console.error(`★ 入れ物 ${NAME} が既にあります。消してよいか確かめてから docker rm -f ${NAME} してください`);
    process.exit(2);
  }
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
  psql(SEED_SQL);
  const seedBefore = countSeed();
  console.log(`前のタグの DB に行を入れた: ${JSON.stringify(seedBefore)}`);

  step('3. いまの main の migrate (1 回目)');
  const firstOutput = migrate(path.join(ROOT, 'server/src/db/migrate.mts'));
  console.log(firstOutput);
  step('4. もう 1 回 (何も流れないはず)');
  const secondOutput = migrate(path.join(ROOT, 'server/src/db/migrate.mts'));
  console.log(secondOutput.split('\n').slice(-1)[0]);
  const seedAfter = countSeed();
  console.log(`上げた後の行: ${JSON.stringify(seedAfter)}`);

  let health: number | null = null;
  if (BOOT) {
    step('5. 上げた DB で本体を起動し、/api/health を見る');
    health = await bootAndCheckHealth();
    console.log(`/api/health: ${health || '返事なし'}`);
  }

  const r = judgeWalk({ expectedNew, firstOutput, secondOutput, seedBefore, seedAfter, health });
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
