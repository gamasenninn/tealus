/**
 * migration の中身の印 (全体監査 2026-12-29 の 19、#701)
 *
 * `src/db/migrations/CHECKSUMS` に各 .sql の sha256 を書いておき、**前からあるファイルの中身が変わっていない**ことを確かめる。
 * ★ 台帳 (DB の schema_migrations) は変えない。台帳はファイル名しか持たないので、流したあとに中身を変えても気づけない
 *   (016・051 は実際に流したあとで直した。直すのは悪くないが、黙って変わるのが困る)。印は repo の中だけで持つ
 *
 *   npm run migrations:lock            新しいファイルの印を足すだけ (前からある印は変えない)
 *   npm run migrations:lock -- --rehash 051_tasks_held_section.sql
 *                                      わざと直したファイルの印を書き直す (直した理由はそのファイルの注に書く)
 *   npm run migrations:check           確かめるだけ (CI。server の試し migrationsChecksums.test でも見る)
 *
 * ★ 改行は LF にそろえてから数える (Windows で取り出すと CRLF になる。機械で印が変わらないように)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../src/db/migrations');
export const CHECKSUMS_NAME = 'CHECKSUMS';

const HEADER = [
  '# migration の中身の印 (sha256、改行は LF にそろえて数える)。server/scripts/migrationsLock.mts',
  '# ★ 手で直さない。新しいファイルは npm run migrations:lock、わざと直したファイルは --rehash <名前>',
];

export function hashSql(text: string): string {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function readCurrent(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    out.set(f, hashSql(fs.readFileSync(path.join(dir, f), 'utf8')));
  }
  return out;
}

export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line);
    if (!m) throw new Error(`${CHECKSUMS_NAME} の読めない行: ${line}`);
    out.set(m[2], m[1]);
  }
  return out;
}

export function formatChecksums(locked: Map<string, string>): string {
  const names = [...locked.keys()].sort();
  return [...HEADER, ...names.map((n) => `${locked.get(n)}  ${n}`)].join('\n') + '\n';
}

export interface LockDiff {
  /** 印と中身が違う (前からあるファイルを変えた) */
  changed: string[];
  /** 印はあるがファイルが無い (消した・名前を変えた) */
  missing: string[];
  /** ファイルはあるが印が無い (新しいファイル。lock で足す) */
  unlisted: string[];
}

export function diffLock(current: Map<string, string>, locked: Map<string, string>): LockDiff {
  const changed: string[] = [];
  const missing: string[] = [];
  const unlisted: string[] = [];
  for (const [name, h] of locked) {
    if (!current.has(name)) missing.push(name);
    else if (current.get(name) !== h) changed.push(name);
  }
  for (const name of current.keys()) if (!locked.has(name)) unlisted.push(name);
  return { changed, missing, unlisted };
}

function readLocked(dir: string): Map<string, string> {
  const p = path.join(dir, CHECKSUMS_NAME);
  return fs.existsSync(p) ? parseChecksums(fs.readFileSync(p, 'utf8')) : new Map();
}

/** 確かめるだけ。問題があれば文の配列 (空なら通る) */
export function checkMigrations(dir: string = MIGRATIONS_DIR): string[] {
  const d = diffLock(readCurrent(dir), readLocked(dir));
  const problems: string[] = [];
  for (const n of d.changed) problems.push(`前からある migration の中身が変わった: ${n} (わざと直したなら npm run migrations:lock -- --rehash ${n}、理由はファイルの注に)`);
  for (const n of d.missing) problems.push(`印のある migration が無い: ${n} (流した migration は消さない・名前を変えない。本番の台帳はその名前で覚えている)`);
  for (const n of d.unlisted) problems.push(`印の無い migration: ${n} (npm run migrations:lock で足す)`);
  return problems;
}

/** 新しいファイルの印を足す。前からある印は rehash に名前があるものだけ書き直す */
export function lockMigrations(dir: string = MIGRATIONS_DIR, rehash: string[] = []): { added: string[]; rehashed: string[]; problems: string[] } {
  const current = readCurrent(dir);
  const locked = readLocked(dir);
  const d = diffLock(current, locked);
  const problems: string[] = [];
  for (const n of rehash) if (!current.has(n)) problems.push(`--rehash の名前のファイルが無い: ${n}`);
  for (const n of d.changed) if (!rehash.includes(n)) problems.push(`前からある migration の中身が変わった: ${n} (わざと直したなら --rehash ${n})`);
  for (const n of d.missing) problems.push(`印のある migration が無い: ${n}`);
  if (problems.length) return { added: [], rehashed: [], problems };
  const rehashed = d.changed.filter((n) => rehash.includes(n));
  for (const n of [...d.unlisted, ...rehashed]) locked.set(n, current.get(n)!);
  fs.writeFileSync(path.join(dir, CHECKSUMS_NAME), formatChecksums(locked));
  return { added: d.unlisted, rehashed, problems };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes('--check')) {
    const problems = checkMigrations();
    if (problems.length) {
      for (const p of problems) console.error('✗ ' + p);
      process.exit(1);
    }
    console.log(`migration の印: ${readCurrent(MIGRATIONS_DIR).size} 本とも合っています`);
  } else {
    const rehash: string[] = [];
    for (let i = 0; i < args.length; i++) if (args[i] === '--rehash' && args[i + 1]) rehash.push(args[++i]);
    const r = lockMigrations(MIGRATIONS_DIR, rehash);
    if (r.problems.length) {
      for (const p of r.problems) console.error('✗ ' + p);
      process.exit(1);
    }
    console.log(`印を足した: ${r.added.length} 本${r.added.length ? ' (' + r.added.join(', ') + ')' : ''}` + (r.rehashed.length ? ` / 書き直した: ${r.rehashed.join(', ')}` : ''));
  }
}
