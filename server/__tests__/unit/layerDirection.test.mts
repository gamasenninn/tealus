/**
 * 本体の層の向き (docs/03「層の決まり」、2026-12-02 構造的なレビューの続き)
 *
 * ★ routes → services → db の向きは守られていたが、どこにも書かれておらず、守るテストも無かった。
 *   今 0 本の「逆向きの辺」が 1 本でも生えたら止める (直す前に docs/03 を読む)
 * ★ 見るのは import 文 (静的・動的とも) の行き先のフォルダだけ。中身の使い方は見ない
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '../../src');

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return filesUnder(p);
    return /\.m?ts$/.test(e.name) && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}

/** そのファイルが import している src 直下のフォルダ名 (routes・services など) */
function importedTopDirs(file: string, text = fs.readFileSync(file, 'utf8')): string[] {
  const specs = [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]);
  return specs.flatMap((s) => {
    const rel = path.relative(SRC, path.resolve(path.dirname(file), s));
    if (rel.startsWith('..')) return [];
    const top = rel.split(path.sep)[0];
    return [top];
  });
}

/** 層 → 読んではいけない層 */
const FORBIDDEN: Record<string, string[]> = {
  services: ['routes'],
  socket: ['routes'],
  middleware: ['routes'],
  db: ['routes', 'services', 'socket', 'middleware'],
  utils: ['routes', 'services', 'socket', 'middleware', 'db'],
  lib: ['routes', 'services', 'socket', 'middleware', 'db'],
  constants: ['routes', 'services', 'socket', 'middleware', 'db', 'utils', 'lib'],
};

describe('本体の層の向き (docs/03 層の決まり)', () => {
  for (const [layer, banned] of Object.entries(FORBIDDEN)) {
    it(`${layer}/ は ${banned.join('・')} を import しない`, () => {
      const dir = path.join(SRC, layer);
      const bad = filesUnder(dir).flatMap((f) =>
        importedTopDirs(f).filter((t) => banned.includes(t)).map((t) => `${path.relative(SRC, f)} → ${t}/`));
      expect(bad).toEqual([]);
    });
  }

  it('★ routes の口どうしは仕事を貸し借りしない (共有するものは services へ。admin/index の router の束ねは別)', () => {
    // 構造改善 6-6 (2026-12-03): bot.mts が tags.mts の「タグの変化を部屋に知らせる」を借りていた (配る仕事が routes に残る元)
    const bad = filesUnder(path.join(SRC, 'routes'))
      .filter((f) => !f.endsWith(path.join('admin', 'index.mts')))
      .flatMap((f) => {
        const text = fs.readFileSync(f, 'utf8');
        return [...text.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)].map((m) => `${path.relative(SRC, f)} → ${m[1]}`);
      });
    expect(bad).toEqual([]);
  });

  it('見張りが効く: 逆向きの import を見つけられる (道具の自己点検)', () => {
    const probe = path.join(SRC, 'services', 'probe.mts');   // ★ ファイルは作らない (src を汚さない)
    const text = ["import { router } from '../routes/auth.mts';", "const m = await import('../routes/rooms.mts');"].join('\n');
    expect(importedTopDirs(probe, text)).toEqual(['routes', 'routes']);
  });
});
