/**
 * cc-queue の「since より後」は、同じ id の **最初の** 行から数える (リファクタリングループ 39、12-01 に確かめて固定)
 *
 * ★ 同じ投稿の id が受け箱に 2 回載ることがある (編集で @cc- を消し、また足すと積み直す。ccIntakeUpdated)。
 *   id だけでは「1 回目まで受け取った人」と「2 回目まで受け取った人」を区別できない。
 *   最後の一致から数えると、1 回目までの人は間の便を黙って落とす (watermark で引く /pending では「未処理 0 件」と出る)。
 *   最初の一致なら、2 回目までの人に間の便と 2 回目を送り直すだけ。取りこぼすより多く送る方に倒す
 * ★ ループ 39 で一度「最後の一致」に直しかけ、見直しで取りこぼしの道に気づいて戻した。直す前にここを読むこと
 * ★ agent-server の写しは agent-server/__tests__/unit/ccBacklogSince.test.mts
 */
import { backlogSince } from '../../src/routes/ccQueue.mts';
import { logger } from '../../src/utils/logger.mts';

const ev = (id: string) => ({ id, room_id: 'r', content: id });

describe('backlogSince (本体)', () => {
  it('★ 同じ id が 2 回あれば、最初の行より後を全部 (間の c を落とさない)', () => {
    const events = [ev('a'), ev('b'), ev('c'), ev('b'), ev('d')];
    expect(backlogSince(events, 'b', 'p').map((e) => e.id)).toEqual(['c', 'b', 'd']);
  });
  it('1 回だけなら、その後', () => {
    expect(backlogSince([ev('a'), ev('b'), ev('c')], 'a', 'p').map((e) => e.id)).toEqual(['b', 'c']);
  });
  it('since 無しは空・見つからなければ全部', () => {
    expect(backlogSince([ev('a')], undefined, 'p')).toEqual([]);
    expect(backlogSince([ev('a'), ev('b')], 'zz', 'p').map((e) => e.id)).toEqual(['a', 'b']);
  });
  it('★ 見つからない since を記録に書くときは 1 行に収め、長さも切る (受け手が送ってくる値。改善ループ 159)', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      backlogSince([ev('a')], 'x\n[error] y' + 'z'.repeat(500), 'p');
      const line = String(warn.mock.calls[0][0]);
      expect(line).not.toContain('\n');
      expect(line.length).toBeLessThan(300);
    } finally { warn.mockRestore(); }
  });
});
