/**
 * close した接続が、いまその peer の接続か (改善ループ 162、12-12)。
 * ★ つなぎ直し (rejoined) のあとに古い接続の close が来ても、新しい接続の peer を外さない。
 *   null = もう外れている (つなぎ直し待ち) ので、2 回目の close でタイマーを重ねない
 */
export function closingIsCurrent(peerWs: unknown, closingWs: unknown): boolean {
  return peerWs !== null && peerWs === closingWs;
}
