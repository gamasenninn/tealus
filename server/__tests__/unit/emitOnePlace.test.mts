/**
 * 同じ知らせ (socket の event) を、何か所からも配らない (構造改善 6-6 の 2 歩目、2026-12-03。構造的なレビュー 1 回目の 10)
 *
 * ★ 写しで配ると、片方だけ形や「一緒にやること」が変わる (例: 退会の知らせと、端末をその部屋の配信から抜くことは対で要る)
 * ★ 見るのは .emit('<event>' の書き場所だけ。受け手 (socket.on) は数えない
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '../../src');
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.mts') ? [path.join(dir, e.name)] : []);

/** event → 配ってよいファイル (src からの道) */
const ONE_PLACE: Record<string, string[]> = {
  // 部屋全員へは services/readCounts。socket の口は「自分を除く」ので自分で配る
  'message:read': ['services/readCounts.mts', 'socket/handlers/read.mts'],
  // 退会の知らせと、端末をその部屋の配信から抜くのは対 (services/memberEvents)
  'member:removed': ['services/memberEvents.mts'],
};

describe('同じ知らせは 1 か所から配る', () => {
  for (const [event, allowed] of Object.entries(ONE_PLACE)) {
    it(`★ ${event} を配るのは ${allowed.join('・')} だけ`, () => {
      const re = new RegExp(`\\.emit\\(\\s*'${event}'`);
      const where = files(SRC).filter((f) => re.test(fs.readFileSync(f, 'utf8')))
        .map((f) => path.relative(SRC, f).split(path.sep).join('/')).sort();
      expect(where).toEqual([...allowed].sort());
    });
  }
});
