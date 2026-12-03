/**
 * 最新の要求の応答だけを使う (#462、2026-12-03)。画面の SearchPage (3aa7a08) と同じ決まり: 要求ごとに番号を振り、最後に出した番号の応答だけを反映する
 *
 * 使い方:
 *   const run = latestOnly();
 *   run(agentApi.getLogs(...)).then((r) => { if (r.latest) setServerLogs(r.value); });
 * ★ 古い要求の失敗は黙って捨てる (もう見ていない画面の失敗)。最新の失敗はそのまま投げる
 */
export function latestOnly() {
  let seq = 0;
  return async function run<T>(p: Promise<T>): Promise<{ latest: true; value: T } | { latest: false }> {
    const mine = ++seq;
    try {
      const value = await p;
      return mine === seq ? { latest: true, value } : { latest: false };
    } catch (e) {
      if (mine !== seq) return { latest: false };
      throw e;
    }
  };
}
