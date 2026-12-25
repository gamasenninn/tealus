/**
 * Migration runner (#406 で台帳を導入)
 *
 * ★★★★ **かつては台帳が無く、毎回すべてのファイルを先頭から流し直していた。**
 *   そのため `008_stamps.sql` が `form` を知らない CHECK 制約を張り直そうとして、
 *   026 以降に作られた form 型のメッセージに弾かれ、**本番 DB に migrate を流せなかった**
 *   (2026-09-05 に #405 の列を足そうとして踏み、027 は手で当てた)。
 *
 * ★★ **空の DB では再現しない** (順に流れて最後に 026 が勝つ)。テストも毎回 drop してから
 *   流していたので、**再生の経路は一度も通っていなかった**。だから長く気づけなかった。
 *
 * 直し方: `schema_migrations` に適用済みのファイル名を記録し、**未適用だけ**を流す。
 *
 * ★ 既存 DB の初期投入は **推測しない**。台帳が無いのにテーブルが在る DB は
 *   「全部適用済み」か「途中まで」か**区別が付かない**ので、止めて人に決めさせる:
 *     npm run migrate -- --baseline    ← 全ファイルを「適用済み」として記録するだけ (流さない)
 *
 * ★★ #500: 上限なしの baseline は **最新まで当ててある DB でしか正しくない**。v0.9.0 の DB は
 *   026 までなので、027 以降が流れないまま適用済みになる。上限を付けられるようにした:
 *     npm run migrate -- --baseline-through 026_message_form_type.sql   ← そこまでを記録。残りは次の通常実行で流れる
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';

const LEDGER = 'schema_migrations';

// ★ 純粋な判断は pg を import しないファイルに置く (#406 / 2026-09-19)。
//   agent-server 側はそちらを直接 import すること (ここを経由すると pg まで要求される)。
import { planMigrations, needsBaseline, baselineTargets } from './migrationPlan.mts';
export { planMigrations, needsBaseline, baselineTargets };

function listMigrationFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
}

async function hasLedgerTable(client: pg.PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = $1`, [LEDGER]);
  return Number(rows[0].n) > 0;
}

async function hasUserTables(client: pg.PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name <> $1`, [LEDGER]);
  return Number(rows[0].n) > 0;
}

export interface MigrateOptions {
  /** 全ファイルを「適用済み」として記録するだけ (流さない)。既存 DB の初期投入用 */
  baseline?: boolean;
  /** #500 このファイルまでを「適用済み」として記録するだけ (流さない)。v0.9.0 からの更新用 */
  baselineThrough?: string;
  /** #673 RLS: 表の持ち主で流したあと、本体の口座 (読み書きだけ) に権限を渡す */
  grantTo?: string | string[];
  /** #674 agent-server 専用の口座 (DB_AGENT_USER): agent-server が使う 9 表を読む・agent_contexts に書く、だけを渡す */
  grantAgent?: string;
  log?: (message: string) => void;
}

const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** #673 RLS: 本体の口座に、全表の読み書きと連番の利用だけを渡す (DDL・DROP は渡さない) */
export async function grantAppRole(client: pg.PoolClient, roles: string | string[]): Promise<void> {
  for (const role of Array.isArray(roles) ? roles : [roles]) {
    if (!ROLE_NAME_RE.test(role)) throw new Error(`口座の名前が不正です: ${role}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    // docs/17 §3.1・§3.6: migrate の台帳は読むだけ・決まりの関数を呼べる・migrate を通さず作った表も渡る
    await client.query(`REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM ${role}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${role}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${role}`);
  }
}

/**
 * 053 が PUBLIC から外した 2 つを、外し直す (改善ループ 156)。何度流しても同じ結果。
 *
 * ★ バックアップから `pg_restore --no-privileges` で戻すと (docs/upgrade-guide「壊れたときの復元」)、関数は PUBLIC から呼べる状態に戻り、
 *   DB 単位の「一時の表を作る権限」はもともとダンプに入らない。台帳には 053 が適用済みと残るので 053 は流れず、
 *   下の grantAppRole は渡すだけだった → 壊れはしないが、守りが黙って緩んだ状態で動き出す。権限を渡し直すときに、ここも外し直す
 */
export async function revokePublicDefaults(client: pg.PoolClient): Promise<void> {
  await client.query(`DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND left(p.proname, 4) = 'app_' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f.sig);
  END LOOP;
END $$`);
  await client.query(`DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'REVOKE TEMPORARY できませんでした (DB の持ち主で流してください)';
END $$`);
}

/**
 * #674 agent-server 専用の口座 (12-02 小野さん A): agent-server が使う表だけを渡す。
 * ★ agent-server の表を足したら AGENT_READ / AGENT_WRITE にも足す (足さないと agent-server が permission denied で落ちる)
 */
export const AGENT_READ = ['agent_contexts', 'messages', 'message_media', 'room_members', 'users', 'dictionary_terms', 'dictionary_aliases', 'organon_sync_runs', 'schema_migrations'];
export const AGENT_WRITE = ['agent_contexts'];
export async function grantAgentRole(client: pg.PoolClient, role: string): Promise<void> {
  if (!ROLE_NAME_RE.test(role)) throw new Error(`口座の名前が不正です: ${role}`);
  await client.query(`GRANT SELECT ON ${AGENT_READ.join(', ')} TO ${role}`);
  await client.query(`GRANT INSERT, UPDATE ON ${AGENT_WRITE.join(', ')} TO ${role}`);
}

/** #673 RLS: migrate は表の持ち主 (DB_OWNER_USER) で流す。無ければ今までどおり DB_USER */
export function ownerConfigFromEnv(): pg.PoolConfig {
  const owner = process.env.DB_OWNER_USER;
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'tealus',
    user: owner || process.env.DB_USER || 'tealus',
    password: owner ? process.env.DB_OWNER_PASSWORD : (process.env.DB_PASSWORD || 'tealus_dev'),
  };
}

export type MigrationState = 'pending' | 'up-to-date' | 'needs-baseline' | 'unreachable';

/**
 * 未適用の migration を数えるだけ (npm run upgrade の ④、docs/upgrade-guide.md「まとめて更新する」)。
 * ★ DB を変えない (台帳の表も作らない)。★ 投げない (届かなければ unreachable)
 */
export async function migrationStatus(config?: pg.PoolConfig): Promise<{ state: MigrationState; count: number }> {
  const pool = new pg.Pool({ connectionTimeoutMillis: 5000, ...(config || ownerConfigFromEnv()) });
  pool.on('error', () => {});
  const files = listMigrationFiles(path.join(import.meta.dirname, 'migrations'));
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch {
    await pool.end().catch(() => {});
    return { state: 'unreachable', count: 0 };
  }
  try {
    if (!(await hasLedgerTable(client))) {
      return (await hasUserTables(client)) ? { state: 'needs-baseline', count: 0 } : { state: 'pending', count: files.length };
    }
    const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM ${LEDGER}`);
    const count = planMigrations(files, new Set(rows.map((r) => r.filename))).length;
    return count ? { state: 'pending', count } : { state: 'up-to-date', count: 0 };
  } catch {
    return { state: 'unreachable', count: 0 };
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}

export async function migrate(config?: pg.PoolConfig, opts: MigrateOptions = {}): Promise<void> {
  const log = opts.log || ((m: string) => console.log(m));
  const pool = new pg.Pool(config || ownerConfigFromEnv());

  const migrationsDir = path.join(import.meta.dirname, 'migrations');
  const files = listMigrationFiles(migrationsDir);

  const client = await pool.connect();
  try {
    const ledgerExists = await hasLedgerTable(client);
    const baselining = Boolean(opts.baseline || opts.baselineThrough);

    // ★ 推測しない。台帳が無いのにテーブルが在るなら、ここで止めて人に決めさせる
    if (!baselining && needsBaseline(ledgerExists, await hasUserTables(client))) {
      throw new Error(
        `${LEDGER} が無いのに、既にテーブルが存在します。どこまで適用済みか判定できません。\n`
        + `  v0.9.0 以前から上げるなら:  npm run migrate -- --baseline-through 026_message_form_type.sql\n`
        + `                              (026 までを「適用済み」と記録。続けて npm run migrate で 027 以降が流れます)\n`
        + `  最新まで当ててある DB なら:  npm run migrate -- --baseline   (全ファイルを「適用済み」として記録するだけ)\n`
        // ★ #557 2026-10-10 より前の docker-compose.yml は Postgres の初回起動で migrations を流し、台帳を作らなかった
        + `  Docker の初回起動で migrations を流して作った DB なら (10-10 より前の docker-compose.yml):\n`
        + `                              作ってから git pull していなければ  npm run migrate -- --baseline\n`
        + `                              pull していたら、作ったときの最後のファイル名で  npm run migrate -- --baseline-through <ファイル名>\n`
        + `  作り直すなら:                DB を空にしてから npm run migrate`,
      );
    }

    // ★ #500 上限の名前は、台帳を作る前に確かめる (打ち間違いで何かを記録しない)
    if (opts.baselineThrough !== undefined) baselineTargets(files, new Set(), opts.baselineThrough);

    await client.query(
      `CREATE TABLE IF NOT EXISTS ${LEDGER} (
         filename   text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`);

    const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM ${LEDGER}`);
    const applied = new Set(rows.map((r) => r.filename));
    const pending = planMigrations(files, applied);

    if (baselining) {
      const targets = baselineTargets(files, applied, opts.baselineThrough);
      for (const file of targets) {
        await client.query(`INSERT INTO ${LEDGER} (filename) VALUES ($1) ON CONFLICT DO NOTHING`, [file]);
      }
      log(`baseline: ${targets.length} 件を「適用済み」として記録しました (実行はしていません)`);
      const rest = pending.length - targets.length;
      if (rest > 0) log(`  残り ${rest} 件は、続けて npm run migrate で流れます`);
      return;
    }

    if (pending.length === 0) {
      if (opts.grantTo) { await revokePublicDefaults(client); await grantAppRole(client, opts.grantTo); }
      if (opts.grantAgent) await grantAgentRole(client, opts.grantAgent);
      log('適用済みです (未適用の migration はありません)');
      return;
    }

    for (const file of pending) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      log(`Running migration: ${file}`);
      // ★ 1 ファイル = 1 トランザクション。途中で落ちたものを「適用済み」に記録しない
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(`INSERT INTO ${LEDGER} (filename) VALUES ($1)`, [file]);
        await client.query('COMMIT');
      } catch (err) {
        // ★ リファクタリングループ 29: ROLLBACK 自体の失敗で、落ちた migration の理由を隠さない
        await client.query('ROLLBACK').catch((e: unknown) => log(`  ROLLBACK に失敗 (元のエラーを出します): ${e instanceof Error ? e.message : String(e)}`));
        throw err;
      }
      log(`  Done: ${file}`);
    }
    if (opts.grantTo) { await revokePublicDefaults(client); await grantAppRole(client, opts.grantTo); }
    if (opts.grantAgent) await grantAgentRole(client, opts.grantAgent);
    log(`${pending.length} 件の migration を適用しました。`);
  } finally {
    client.release();
    await pool.end();
  }
}

// Run directly
if (import.meta.main) {
  dotenv.config();
  // ★ npm run upgrade の数え: 機械で読む 1 行だけを出して終わる (DB は変えない)
  //   (★ top-level の await は試しの変換が読めないので then で)
  if (process.argv.includes('--status')) {
    void migrationStatus().then((st) => {
      console.log('MIGRATE_STATUS ' + JSON.stringify(st));
      process.exit(0);
    });
  } else {
  const baseline = process.argv.includes('--baseline');
  // #500 --baseline-through <name> / --baseline-through=<name>
  const i = process.argv.findIndex((a) => a === '--baseline-through' || a.startsWith('--baseline-through='));
  const arg = i < 0 ? undefined : process.argv[i];
  const baselineThrough = arg === undefined ? undefined
    : arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : process.argv[i + 1];
  if (arg !== undefined && !baselineThrough) {
    console.error('Migration failed: --baseline-through にはファイル名が要ります (例: 026_message_form_type.sql)');
    process.exit(1);
  }
  const owner = process.env.DB_OWNER_USER;
  const app = process.env.DB_USER;
  const grantTo = owner && app && app !== owner
    ? [app, process.env.DB_SYSTEM_USER].filter((r): r is string => !!r) : undefined;
  const grantAgent = owner ? process.env.DB_AGENT_USER || undefined : undefined;
  migrate(undefined, { baseline, baselineThrough, grantTo, grantAgent }).catch(err => {
    console.error('Migration failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
  }
}
