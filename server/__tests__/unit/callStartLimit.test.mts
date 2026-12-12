/**
 * 通話を新しく始めるのは 1 人 1 分 6 回まで (2026-12-12 改善ループのフォーム 9 番 A)
 * ★ 新しい通話は「開始」の投稿と、部屋の人への着信・通知を出す。連打に歯止めが無かった (この 12 日の最大は 1 分 3 回)
 */
import { createCallStartLimiter } from '../../src/socket/callStartLimit.mts';

describe('createCallStartLimiter', () => {
  test('★ 1 分に 6 回までは通し、7 回目は断る', () => {
    const lim = createCallStartLimiter(6, 60_000);
    const t0 = 1_000_000;
    for (let i = 0; i < 6; i++) expect(lim.allow('u1', t0 + i * 1000)).toBe(true);
    expect(lim.allow('u1', t0 + 7000)).toBe(false);
  });

  test('★ 1 分たてば、また始められる (断った回は数えない)', () => {
    const lim = createCallStartLimiter(6, 60_000);
    const t0 = 1_000_000;
    for (let i = 0; i < 6; i++) lim.allow('u1', t0);
    expect(lim.allow('u1', t0 + 30_000)).toBe(false);
    expect(lim.allow('u1', t0 + 60_001)).toBe(true);
  });

  test('人ごとに数える', () => {
    const lim = createCallStartLimiter(1, 60_000);
    expect(lim.allow('u1', 0)).toBe(true);
    expect(lim.allow('u2', 0)).toBe(true);
    expect(lim.allow('u1', 1)).toBe(false);
  });

  test('古い記録は捨てる (人が増え続けても溜めない)', () => {
    const lim = createCallStartLimiter(6, 60_000);
    lim.allow('u1', 0);
    lim.allow('u2', 0);
    lim.allow('u3', 120_000);
    expect(lim.size()).toBe(1);
  });
});
