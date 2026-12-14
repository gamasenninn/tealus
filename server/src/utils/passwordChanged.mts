/**
 * 鍵 (JWT) が、管理者がパスワードを入れ直すより前のログインのものか (12-13 フォーム 9)
 *
 * ★ 比べるのは「最初にログインした時刻」(auth_at)。使っている間に延ばした鍵も auth_at を引き継ぐので、
 *   入れ直す前のログインから延ばし続けた鍵も断れる。auth_at の無い古い鍵は iat で比べる
 * ★ 秒で比べる (鍵の時刻は秒)。入れ直したのと同じ秒にログインした鍵は通す
 */
export function issuedBeforePasswordChange(
  claims: { iat?: number; auth_at?: number },
  passwordChangedAt: Date | string | null | undefined,
): boolean {
  if (!passwordChangedAt) return false;
  const changedSec = Math.floor(new Date(passwordChangedAt).getTime() / 1000);
  if (!Number.isFinite(changedSec)) return false;
  const loggedInAt = typeof claims.auth_at === 'number' ? claims.auth_at : claims.iat;
  if (typeof loggedInAt !== 'number') return true;   // 時刻の無い鍵は、入れ直しがあれば断る
  return loggedInAt < changedSec;
}
