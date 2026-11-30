import { eventsDay } from '../src/eventsDay.mts';

describe('出来事の記録の日付 (改善ループ 143)', () => {
  test('★ 機械の暦で切る (UTC の日付ではない)', () => {
    const d = new Date(2026, 11, 1, 3, 0, 0);   // 機械の暦で 12-01 03:00
    expect(eventsDay(d)).toBe('20261201');
  });
  test('年をまたぐ', () => {
    expect(eventsDay(new Date(2027, 0, 1, 0, 30))).toBe('20270101');
  });
});
