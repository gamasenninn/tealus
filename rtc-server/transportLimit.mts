/**
 * 1 人 (peer) の通り道 (WebRTC / Plain の transport) は 4 本まで (2026-12-12 改善ループのフォーム 9 番 A)。
 *
 * ★ 通り道は全社で 101 個の口 (rtcMinPort〜rtcMaxPort) を分け合っている。上限が無いと、1 人が作り続けるだけで
 *   口を使い切り、全員がつながらなくなった。
 * ★ ふつうは送り 1・受け 1 の 2 本。読み上げの Plain を足しても 3 本なので、4 本で足りる。
 * ★ 数えるのは閉じていない通り道だけ (閉じたら peer.transports から外す。server.mts)。
 * ★★ 改善ループ 163: ログインした人の peer は「人の id」なので、トランシーバーも同じ peer に rejoined で入る
 *   (12-12 の注記「毎回新しい peer」は誤り)。切れて 15 秒以内につなぎ直すと古い 2 本が残ったまま新しい 2 本を作り、
 *   もう一度で上限に当たって押し直しても入れなくなった → 同じ向きの WebRTC の通り道を作ったら、古い方を閉じる
 *   (sameDirectionToClose)。通話の画面は rejoined で作り直さないので影響しない。
 *   ★ 改善ループ 167: 閉じるのは、作った接続がもう開いていない通り道だけ (server.mts)。同じ人が 2 か所から同じ部屋に
 *   いるときに先の方を閉じると、その音が黙って止まった
 * ★★ 改善ループ 163: 作るのは await の後なので、まとめて送られると全部が「0 本」を見て通っていた
 *   → 作っている途中の本数 (pending) も数える。
 */
export const MAX_TRANSPORTS_PER_PEER = 4;

export function canAddTransport(transports: Record<string, unknown>, pending = 0): boolean {
  return Object.keys(transports).length + pending < MAX_TRANSPORTS_PER_PEER;
}

/** 新しく作った通り道 (keepId) と同じ向きの、ほかの通り道の id。向きを持たないもの (Plain) は含めない */
export function sameDirectionToClose(
  transports: Record<string, { appData?: Record<string, unknown> }>,
  direction: unknown,
  keepId: string,
): string[] {
  if (typeof direction !== 'string' || !direction) return [];
  return Object.entries(transports)
    .filter(([id, t]) => id !== keepId && t.appData?.direction === direction)
    .map(([id]) => id);
}
