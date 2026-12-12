/**
 * 通り道 (transport) の記録の印と、つながらないまま終わった通り道の見張り (#686)。
 *
 * mediasoup の通り道は ICE-lite で、相手 (画面) から STUN の合図が 1 度も届かなければ
 * ICE は new のまま何のイベントも出さない。記録には「つながった」しか残らないので、
 * 「つながらなかった」は見張りを置かないと見えない。
 */

/** 「利用者 ID の先頭 8 文字 / 向き」。どの端末の、どちら向きの通り道かを記録で分けるため */
export function transportLabel(peerId: string | null | undefined, direction: unknown): string {
  // ★ 改善ループ 158: 向きは画面から来る値。send / recv 以外は記録に写さない (改行や長い文字列が 1 行に入るのを防ぐ)
  const dir = direction === 'send' || direction === 'recv' ? direction : '?';
  return `${peerId ? peerId.slice(0, 8) : '?'}/${dir}`;
}

type IceView = { iceState: string; closed?: boolean };

/**
 * 画面が通り道をつないだ (connectTransport) あと、決めた時間がたっても ICE が new のままなら 1 行残す。
 * new のまま = 相手からの合図がこの rtc-server に 1 度も届いていない。
 */
export function watchIceStart(
  transport: IceView,
  label: string,
  log: (line: string) => void,
  ms = 10_000,
  setTimer: (fn: () => void, ms: number) => unknown = (fn, t) => setTimeout(fn, t).unref(),
): void {
  setTimer(() => {
    if (transport.closed) return;
    if (transport.iceState !== 'new') return;
    log(`  [transport ${label}] ★ ICE がつながらない: ${Math.round(ms / 1000)} 秒たっても ${transport.iceState} のまま (相手からの合図が 1 度も届いていない)`);
  }, ms);
}
