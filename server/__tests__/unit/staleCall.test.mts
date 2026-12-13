/**
 * 改善ループ 164: 誰もつながっていない残りの通話を見分ける (call:end が来ずに台帳に残った通話)
 */
import { isStaleCall } from '../../src/socket/staleCall.mts';

describe('isStaleCall', () => {
  test('★ 残っている人が誰もつながっていなければ残り物', () => {
    expect(isStaleCall(['u1', 'u2'], ['u3'])).toBe(true);
  });
  test('★ 1 人でもつながっていれば、いまの通話 (掛けた人は途中参加になる)', () => {
    expect(isStaleCall(['u1', 'u2'], ['u2', 'u3'])).toBe(false);
  });
  test('台帳に人がいなければ残り物', () => {
    expect(isStaleCall([], ['u1'])).toBe(true);
  });
});
