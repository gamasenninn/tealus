/**
 * 改善ループ 141: Light v2 の指示文に今日の日付 (日本時間)。機械の時間帯に依らない
 */
import { todayLine } from '../../src/lib/todayLine.mts';

describe('todayLine', () => {
  it('★ 日本時間の日付・曜日・時刻 (UTC では前の日の 15:30 = 日本の 0:30)', () => {
    expect(todayLine(new Date('2026-11-29T15:30:00Z'))).toContain('2026-11-30 (月) 00:30 (日本時間)');
  });
  it('日本の 23:59 はその日のまま', () => {
    expect(todayLine(new Date('2026-11-29T14:59:00Z'))).toContain('2026-11-29 (日) 23:59');
  });
});
