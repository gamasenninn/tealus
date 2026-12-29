/**
 * DB の今の形の写し `server/schema.sql` を作る・確かめる (全体監査 2026-12-29 の 19、#701。docs/02 の冒頭)
 *
 * 空の使い捨ての DB に migration を全部流し、`pg_dump --schema-only --no-owner --no-privileges` を書き出す。
 *   npm run schema:dump  -- [--docker <コンテナ>]   写しを作り直す (migration を足したら流して、schema.sql も一緒に入れる)
 *   npm run schema:check -- [--docker <コンテナ>]   写しが migration と食い違っていないかだけ (CI の schema-check)
 *
 * ★ 繋ぐ先は DB_HOST・DB_PORT・DB_USER・DB_PASSWORD・DB_NAME。**DB_NAME が schema で始まり、表が 1 つも無い DB** でなければ断る
 *   (本番・試験の DB に流さない。server/.env は読まない)
 * ★ pg_dump の版で出力が揺れるので、版は CI の postgres (postgres:16-alpine) にそろえる: `--docker <コンテナ>` でコンテナの中の pg_dump を使う。
 *   揺れる行 (SET・set_config・コメント・\restrict の鍵) は落とす
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { migrate } from '../src/db/migrate.mts';

export const SCHEMA_FILE = path.resolve(import.meta.dirname, '../schema.sql');

const HEADER = [
  '-- DB の今の形の写し (migration を全部流した後の pg_dump --schema-only --no-owner --no-privileges)。',
  '-- ★ 手で直さない。作り直しは server で npm run schema:dump (server/scripts/schemaDump.mts)。CI の schema-check が食い違いを見る',
  '',
];

/** pg_dump の出力から、版や回ごとに揺れる行を落とす */
export function normalizeDump(dump: string): string {
  const kept: string[] = [];
  for (const raw of dump.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (line.startsWith('--')) continue;                       // コメント (版の行・「Name: …; Type: …」)
    if (/^SET\s/.test(line)) continue;                         // SET statement_timeout など
    if (line.startsWith('SELECT pg_catalog.set_config(')) continue;
    if (/^\\(un)?restrict\b/.test(line)) continue;             // 16.10 以降の pg_dump が付ける、回ごとに変わる鍵
    if (line === '' && (kept.length === 0 || kept[kept.length - 1] === '')) continue;   // 空行は 1 つまで
    kept.push(line);
  }
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  return [...HEADER, ...kept].join('\n') + '\n';
}

function connFromEnv(): pg.PoolConfig {
  const database = process.env.DB_NAME ?? '';
  if (!database.startsWith('schema')) {
    throw new Error(`DB_NAME が schema で始まりません (${database || '空'})。写しは使い捨ての DB でだけ作ります`);
  }
  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  };
}

async function assertEmpty(config: pg.PoolConfig): Promise<void> {
  const c = new pg.Client(config);
  await c.connect();
  try {
    const { rows } = await c.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'`);
    if (Number(rows[0].n) > 0) throw new Error(`${config.database} に表があります。空の DB で流してください (作り直す: docker rm -f してから立て直す)`);
  } finally {
    await c.end();
  }
}

function runPgDump(config: pg.PoolConfig, docker?: string): string {
  const dumpArgs = ['--schema-only', '--no-owner', '--no-privileges', '-U', String(config.user), '-d', String(config.database)];
  const r = docker
    // コンテナの中では local の socket で繋ぐ (公式の postgres の型は local を trust にしている)
    ? spawnSync('docker', ['exec', docker, 'pg_dump', ...dumpArgs], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    : spawnSync(process.env.PG_DUMP || 'pg_dump', [...dumpArgs, '-h', String(config.host), '-p', String(config.port)], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PGPASSWORD: String(config.password ?? '') },
    });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`pg_dump が失敗 (${r.status}): ${r.stderr}`);
  return r.stdout;
}

/** 1 行目から比べて、最初に食い違う所を返す (無ければ null) */
export function firstDifference(expected: string, actual: string): string | null {
  const a = expected.replace(/\r\n/g, '\n').split('\n');
  const b = actual.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `${i + 1} 行目\n  schema.sql: ${a[i] ?? '(無い)'}\n  migration : ${b[i] ?? '(無い)'}`;
  }
  return null;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const di = args.indexOf('--docker');
  const docker = di >= 0 ? args[di + 1] : undefined;
  void (async () => {
    const config = connFromEnv();
    await assertEmpty(config);
    await migrate(config, { log: () => {} });
    const dump = normalizeDump(runPgDump(config, docker));
    if (!check) {
      fs.writeFileSync(SCHEMA_FILE, dump);
      console.log(`書き出した: ${path.relative(process.cwd(), SCHEMA_FILE)} (${dump.split('\n').length} 行)`);
      return;
    }
    const current = fs.existsSync(SCHEMA_FILE) ? fs.readFileSync(SCHEMA_FILE, 'utf8') : '';
    const diff = firstDifference(current, dump);
    if (diff) {
      console.error(`✗ server/schema.sql が migration を流した形と食い違っています。server で npm run schema:dump を流し、schema.sql も一緒に入れてください\n${diff}`);
      process.exit(1);
    }
    console.log('server/schema.sql は migration を流した形と合っています');
  })().catch((err) => {
    console.error('schema の写しに失敗:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
