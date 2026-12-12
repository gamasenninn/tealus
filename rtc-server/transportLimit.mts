/**
 * 1 人 (peer) の通り道 (WebRTC / Plain の transport) は 4 本まで (2026-12-12 改善ループのフォーム 9 番 A)。
 *
 * ★ 通り道は全社で 101 個の口 (rtcMinPort〜rtcMaxPort) を分け合っている。上限が無いと、1 人が作り続けるだけで
 *   口を使い切り、全員がつながらなくなった。
 * ★ ふつうは送り 1・受け 1 の 2 本。通話の画面はつなぎ直し (rejoined) で作り直さず、トランシーバーは毎回新しい peer で入る。
 *   読み上げの Plain を足しても 3 本なので、4 本で足りる。
 * ★ 数えるのは閉じていない通り道だけ (閉じたら peer.transports から外す。server.mts)。
 */
export const MAX_TRANSPORTS_PER_PEER = 4;

export function canAddTransport(transports: Record<string, unknown>): boolean {
  return Object.keys(transports).length < MAX_TRANSPORTS_PER_PEER;
}
