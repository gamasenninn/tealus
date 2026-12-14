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
