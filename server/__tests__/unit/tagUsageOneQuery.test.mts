/**
 * 「自分の部屋のタグの使われ方」の一覧は tagRepo の 1 つで引く (構造改善 6-1、2026-12-03。構造的なレビュー 1 回目の 8)
 * ★ 人の口 (GET /api/tags/all) と bot の口 (GET /api/bot/tags) に同じ SQL の写しがあった (bot の方は頼んだ人の部屋に絞る 1 行だけ多い)
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '../../src');
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.mts') ? [path.join(dir, e.name)] : []);

it('★ タグの使われ方の集計 (GROUP BY t.name, t.is_todo) は services/tagRepo.mts だけにある', () => {
  const where = files(SRC).filter((f) => /GROUP BY t\.name, t\.is_todo/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(SRC, f).split(path.sep).join('/'));
  expect(where).toEqual(['services/tagRepo.mts']);
});
