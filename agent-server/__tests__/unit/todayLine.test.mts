/**
 * 改善ループ 141: Light v2 の指示文に今日の日付 (日本時間)。機械の時間帯に依らない
 */
import { todayLine } from '../../src/lib/todayLine.mts';

describe('todayLine', () => {
  it('★ 日本時間の日付・曜日・時刻 (UTC では前の日の 15:30 = 日本の 0:30)', () => {
    expect(todayLine(new Date('2026-11-29T15:30:00Z'))).toContain('2026-11-30 (月) 00:30 (日本時間)');
  });
  it('★ 月日だけの期限は今日以降でいちばん近いその日 (年をまたぐ) と添える (改善ループ 161: 12 月に「1月5日まで」を前の年にしない)', () => {
    const line = todayLine(new Date('2026-12-28T03:00:00Z'));
    expect(line).toContain('期限・予定の年の無い月日');
    expect(line).toContain('年をまたぐ');
    expect(line).toContain('過去の話');   // 改善ループ 162: 期限に限る (過去の投稿探しを来年に読まない)
  });
  it('日本の 23:59 はその日のまま', () => {
    expect(todayLine(new Date('2026-11-29T14:59:00Z'))).toContain('2026-11-29 (日) 23:59');
  });
});
