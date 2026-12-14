/**
 * 口 (listenPort) を開く。取れなければ理由を記録に残して終わる (2026-12-14)
 *
 * ★ 12-14 に 3 回、古い rtc-server が口 3100 を持ったまま新しい方が起動に失敗し、記録には何も残らなかった。
 *   原因: 口が使用中のとき、http サーバの error は WebSocketServer にも流れる (ws が付け直す)。
 *   WebSocketServer に error の受け手が無いので「Unhandled 'error' event」で即座に落ち、
 *   server.on('error') の案内 (「使用中です」) まで届いていなかった (小野さんの端末の画面で分かった)
 * ★ 受け手は listen の前に、http サーバと WebSocketServer の両方に付ける。同じ失敗が 2 回届くので 1 回だけ扱う
 */
import type http from 'node:http';
import type { EventEmitter } from 'node:events';

export function listenOrExplain(
  server: http.Server,
  wss: EventEmitter,
  port: number,
  onListening: () => void,
  onFail: (err: NodeJS.ErrnoException) => void,
): void {
  let failed = false;
  const fail = (err: NodeJS.ErrnoException) => {
    if (failed) return;
    failed = true;
    onFail(err);
  };
  server.on('error', fail);
  wss.on('error', fail);
  server.listen(port, onListening);
}

/**
 * Ctrl+C (SIGINT) / SIGTERM で必ず終わる (2026-12-14)
 *
 * ★ mediasoup の Worker は自分の後片付けのために SIGINT・SIGTERM の受け手を付ける (node_modules/mediasoup Worker.js)。
 *   受け手が 1 つでもあると Node は「Ctrl+C で終わる」既定の動きをやめるので、Worker だけ閉じて
 *   http サーバ (口 3100) は動き続けた。端末の npm と cmd は終わり、親の無い node が口を持ったまま残る
 *   → 次に起動した rtc-server が口を取れない。12-14 に 3 回 (小野さん「Ctrl+C で止めた」)
 */
export function exitOnSignals(
  proc: { once: (ev: 'SIGINT' | 'SIGTERM', fn: () => void) => unknown },
  onSignal: (signal: 'SIGINT' | 'SIGTERM') => void,
): void {
  proc.once('SIGINT', () => onSignal('SIGINT'));
  proc.once('SIGTERM', () => onSignal('SIGTERM'));
}
