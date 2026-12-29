/**
 * migration の中身の印 (全体監査 2026-12-29 の 19、#701)。scripts/migrationsLock.mts
 * ★ DB に繋がない (docs/05 §3)。前からある migration の中身が黙って変わったら、ここで落ちる
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkMigrations, lockMigrations, hashSql, parseChecksums } from '../../scripts/migrationsLock.mts';

describe('migration の中身の印', () => {
  it('★ repo の migration は、どれも CHECKSUMS の印と合う (落ちたら: 新しいファイルは npm run migrations:lock、前からあるファイルは直さない)', () => {
    expect(checkMigrations()).toEqual([]);
  });

  describe('道具の動き (一時フォルダで)', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-lock-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    const put = (n: string, s: string) => fs.writeFileSync(path.join(dir, n), s);

    it('新しいファイルは lock で足すだけで通る。前からある印は変えない', () => {
      put('001_a.sql', 'CREATE TABLE a (id int);\n');
      expect(lockMigrations(dir).added).toEqual(['001_a.sql']);
      const first = fs.readFileSync(path.join(dir, 'CHECKSUMS'), 'utf8');
      put('002_b.sql', 'CREATE TABLE b (id int);\n');
      expect(checkMigrations(dir)).toEqual([expect.stringContaining('印の無い migration: 002_b.sql')]);
      expect(lockMigrations(dir).added).toEqual(['002_b.sql']);
      expect(checkMigrations(dir)).toEqual([]);
      expect(parseChecksums(fs.readFileSync(path.join(dir, 'CHECKSUMS'), 'utf8')).get('001_a.sql')).toBe(parseChecksums(first).get('001_a.sql'));
    });

    it('★ 前からあるファイルの中身を変えると、check は落ち、lock も --rehash なしでは書き直さない', () => {
      put('001_a.sql', 'CREATE TABLE a (id int);\n');
      lockMigrations(dir);
      put('001_a.sql', 'CREATE TABLE a (id bigint);\n');
      expect(checkMigrations(dir)).toEqual([expect.stringContaining('中身が変わった: 001_a.sql')]);
      expect(lockMigrations(dir).problems).toHaveLength(1);
      expect(checkMigrations(dir)).toHaveLength(1);
      expect(lockMigrations(dir, ['001_a.sql']).rehashed).toEqual(['001_a.sql']);
      expect(checkMigrations(dir)).toEqual([]);
    });

    it('印のあるファイルを消すと落ちる', () => {
      put('001_a.sql', 'x');
      lockMigrations(dir);
      fs.rmSync(path.join(dir, '001_a.sql'));
      expect(checkMigrations(dir)).toEqual([expect.stringContaining('印のある migration が無い: 001_a.sql')]);
    });

    it('改行が CRLF でも LF でも同じ印 (Windows で取り出しても落ちない)', () => {
      expect(hashSql('a\r\nb\r\n')).toBe(hashSql('a\nb\n'));
    });
  });
});
