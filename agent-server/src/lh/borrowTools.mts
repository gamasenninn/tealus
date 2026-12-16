/**
 * LH の CLI (--tools-from <部屋>) — ほかの部屋に足してある道具を、その回だけ借りる (12-16)。
 *
 * ★ なぜ: 部屋の道具 (社内 DB など) は部屋ごとの設定 (_room-configs/.../mcp_config.json) にあり、試験の部屋には無い。
 *   12-16 の 1 回目で、元の便 (1対1 の部屋) では DB の道具で答えた問い 4 が「DB の道具がつながっていない」で止まった。
 * ★ 守り: 試験は書かない。借りられるのは「読むだけにできる」と分かっている道具だけ:
 *   - dbhub (@bytebase/dbhub): `--dsn <接続先>` を外し、execute_sql を readonly = true にした設定ファイル (--config) で起こす。
 *     dbhub 1.x は --readonly の旗を受け付けず、読むだけは設定ファイルの [[tools]] でしか指定できない。
 *     接続先は設定ファイルに書かず ${LH_DBHUB_DSN} で参照し、値はその道具の環境にだけ渡す (ファイルに秘密を残さない)
 *   - それ以外の道具は借りない (読むだけにできるか分からない)。借りなかった名前を返して記録に残す
 */
import fs from 'node:fs';
import path from 'node:path';

type Def = { command?: string; args?: unknown[]; env?: Record<string, string>; [k: string]: unknown };

const DSN_ENV = 'LH_DBHUB_DSN';

export function isDbhub(def: Def): boolean {
  return Array.isArray(def.args) && def.args.some((a) => typeof a === 'string' && /(^|\/)@bytebase\/dbhub(@|$)/.test(a));
}

export function dbhubReadonlyToml(): string {
  return [
    '# LH (試験) 用: 社内 DB を読むだけで使う。接続先はここに書かない (道具の環境から読む)',
    '[[sources]]',
    'id = "default"',
    `dsn = "\${${DSN_ENV}}"`,
    '',
    '[[tools]]',
    'name = "execute_sql"',
    'source = "default"',
    'readonly = true',
    '',
    '# 本番 (--dsn で起こす形) と同じく、表や列を探す道具も出す (読むだけ)',
    '[[tools]]',
    'name = "search_objects"',
    'source = "default"',
    '',
  ].join('\n');
}

/** dbhub の定義を「読むだけ」の形にする。--dsn が無ければ借りない (null) */
export function toReadonlyDbhub(def: Def, configPath: string): Def | null {
  const args = (def.args ?? []).map(String);
  const i = args.indexOf('--dsn');
  const dsn = i >= 0 ? args[i + 1] : undefined;
  if (!dsn || dsn.includes('${')) return null;   // 実体になっていない (.env に無い) なら借りない
  const rest = args.filter((_, j) => j !== i && j !== i + 1 && !String(args[j]).startsWith('--readonly'));
  return { ...def, args: [...rest, '--config', configPath.replace(/\\/g, '/')], env: { ...(def.env ?? {}), [DSN_ENV]: dsn } };
}

/**
 * 借りる道具を組み立てる。dir に読むだけの設定ファイルを置く (秘密は入らない)。
 * 戻り値: servers = 渡す道具 / skipped = 借りなかった名前
 */
export function borrowTools(servers: Record<string, Def>, dir: string): { servers: Record<string, Def>; skipped: string[] } {
  const out: Record<string, Def> = {};
  const skipped: string[] = [];
  for (const [name, def] of Object.entries(servers)) {
    if (!isDbhub(def)) { skipped.push(name); continue; }
    const configPath = path.join(dir, `${name}-readonly.toml`);
    const ro = toReadonlyDbhub(def, configPath);
    if (!ro) { skipped.push(name); continue; }
    fs.writeFileSync(configPath, dbhubReadonlyToml());
    out[name] = ro;
  }
  return { servers: out, skipped };
}
