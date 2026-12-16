/**
 * 12-16 LH --tools-from: ほかの部屋の道具をその回だけ借りる。借りられるのは読むだけにできる dbhub だけ
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { borrowTools, toReadonlyDbhub, isDbhub, dbhubReadonlyToml } from '../../src/lh/borrowTools.mts';

const DSN = 'mysql://u:secret@127.0.0.1:3306/db';
const dbhub = { command: 'npx', args: ['-y', '@bytebase/dbhub@1.5.0', '--transport', 'stdio', '--dsn', DSN] };

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lhborrow-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('dbhub を見分ける (版つき・版なし)', () => {
  expect(isDbhub(dbhub)).toBe(true);
  expect(isDbhub({ args: ['-y', '@bytebase/dbhub'] })).toBe(true);
  expect(isDbhub({ args: ['-y', 'tavily-mcp'] })).toBe(false);
});

it('★ --dsn を外し、読むだけの設定ファイル (--config) で起こす。接続先は道具の環境にだけ渡す', () => {
  const ro = toReadonlyDbhub(dbhub, path.join(dir, 'x.toml'))!;
  expect(ro.args).toEqual(['-y', '@bytebase/dbhub@1.5.0', '--transport', 'stdio', '--config', path.join(dir, 'x.toml').replace(/\\/g, '/')]);
  expect(ro.args).not.toContain(DSN);
  expect(ro.env).toEqual({ LH_DBHUB_DSN: DSN });
});

it('★ 設定ファイルは execute_sql を readonly = true にし、接続先の値を含まない', () => {
  const toml = dbhubReadonlyToml();
  expect(toml).toMatch(/\[\[tools\]\]\s*\nname = "execute_sql"\s*\nsource = "default"\s*\nreadonly = true/);
  expect(toml).toContain('dsn = "${LH_DBHUB_DSN}"');
  expect(toml).toMatch(/name = "search_objects"/);   // 本番と同じ道具の顔ぶれ
});

it('★ 接続先が実体になっていない (${VAR} のまま) なら借りない', () => {
  expect(toReadonlyDbhub({ args: ['@bytebase/dbhub', '--dsn', '${HKSDB_DSN}'] }, 'x')).toBeNull();
  expect(toReadonlyDbhub({ args: ['@bytebase/dbhub'] }, 'x')).toBeNull();
});

it('★ dbhub 以外は借りない (読むだけにできるか分からない)。設定ファイルは秘密を含まない形で置く', () => {
  const r = borrowTools({ 'dbhub-mysql': dbhub, other: { command: 'npx', args: ['some-mcp'] } }, dir);
  expect(Object.keys(r.servers)).toEqual(['dbhub-mysql']);
  expect(r.skipped).toEqual(['other']);
  const file = fs.readFileSync(path.join(dir, 'dbhub-mysql-readonly.toml'), 'utf8');
  expect(file).not.toContain('secret');
  expect(file).toContain('readonly = true');
});
