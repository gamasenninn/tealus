/**
 * 12-13 フォーム 9: 管理者がパスワードを入れ直したら、それより前のログインの鍵は使えない
 */
import { issuedBeforePasswordChange } from '../../src/utils/passwordChanged.mts';

describe('issuedBeforePasswordChange', () => {
  const changed = new Date('2026-12-14T05:00:00Z');
  const sec = Math.floor(changed.getTime() / 1000);

  it('入れ直したことが無ければ通す', () => {
    expect(issuedBeforePasswordChange({ iat: 1, auth_at: 1 }, null)).toBe(false);
  });
  it('★ 入れ直す前のログインは断る (延ばした鍵も auth_at で見る)', () => {
    expect(issuedBeforePasswordChange({ iat: sec + 100, auth_at: sec - 1 }, changed)).toBe(true);
  });
  it('入れ直した後 (同じ秒を含む) のログインは通す', () => {
    expect(issuedBeforePasswordChange({ iat: sec, auth_at: sec }, changed)).toBe(false);
    expect(issuedBeforePasswordChange({ iat: sec + 5, auth_at: sec + 5 }, changed)).toBe(false);
  });
  it('auth_at の無い古い鍵は iat で比べる', () => {
    expect(issuedBeforePasswordChange({ iat: sec - 10 }, changed)).toBe(true);
    expect(issuedBeforePasswordChange({ iat: sec + 10 }, changed)).toBe(false);
  });
});
