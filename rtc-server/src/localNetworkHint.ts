/**
 * Android で声の通り道がつながらないときの案内 (#686、小野さん判断 B 2026-12-11)。
 *
 * Android は Chrome に「付近のデバイス」(ローカル ネットワーク) の権限が無いと、社内の機械
 * (rtc-server) への直接の通信を OS が止める。携帯の回線では止めないので「Wi-Fi だけ届かない」になる。
 * 許可したあとも Chrome を強制停止して開き直すまで効かなかった (12-11 の実機)。
 *
 * ★ 写し: 本物は client/src/services/localNetworkHint.ts。rtc-server は別の包みで、Docker のビルドは rtc-server/ しか写さないので
 *   相手のソースを import できない (改善ループ 158)。中身は server の copiesAcrossPackages.test.mts が突き合わせる。
 * ★ トランシーバー (useTransceiver) と通話の画面 (rtc-server/src/client.ts) の両方から使う。
 *   ブラウザの API には触らない (UA と状態は呼ぶ側が渡す) ので、どちらの束ね方でも動く。
 */

export const LOCAL_NETWORK_HINT =
  '声の通り道がつながりません。Android の場合は、設定 → アプリ → Chrome → 権限 →「付近のデバイス」を「許可」にし、Chrome を強制停止して開き直してください。';

/** Chrome は UA の版を「Android 10」に固定しているので、版は見ずに Android かどうかだけを見る */
export function isAndroid(ua: string): boolean {
  return /Android/i.test(ua);
}

type WatchOptions = {
  ms?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
};

/**
 * 送りの通り道がつなぎ始めた (mediasoup-client の 'connect') ときに呼ぶ。
 * 決めた時間がたっても 'connected' でなければ onStuck を 1 度だけ呼ぶ。戻り値は止める関数。
 */
export function watchSendConnect(
  getState: () => string,
  onStuck: () => void,
  { ms = 10_000, setTimer = (fn, t) => setTimeout(fn, t), clearTimer = (id) => clearTimeout(id as ReturnType<typeof setTimeout>) }: WatchOptions = {},
): () => void {
  let done = false;
  const id = setTimer(() => {
    if (done) return;
    done = true;
    const state = getState();
    if (state === 'connected' || state === 'closed') return;
    onStuck();
  }, ms);
  return () => {
    done = true;
    clearTimer(id);
  };
}
