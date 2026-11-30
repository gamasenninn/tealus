/**
 * 画面の点灯 (Screen Wake Lock) を 1 つ持つ。
 *
 * ★ リファクタリングループ 6 (11-30): 連続再生 (useVoiceContinuousPlay)・録音 (VoiceRecorder)・アプリパネル (useAppPanel) が
 *   別々に持っていて、次の守りは連続再生にしか無かった (改善ループ 144〜147 で足したもの):
 *   - 取りに行っている間 (request は非同期) に「離す」が来たら、取れたあとで離す (以前は空振りして点いたまま残った)
 *   - 画面を隠すとブラウザが点灯を外すので、戻ったとき、まだ要るなら取り直す (長い録音・アプリが裏へ回ると点灯なしのままだった)
 *   - 離すときの失敗を拾う (拾わないと未処理の拒否になる)
 * ★ 使い終わったら dispose (戻ったときの取り直しの見張りを外し、持っていれば離す)
 */
export interface WakeLockHolder {
  acquire(): void;
  release(): void;
  dispose(): void;
}

export function createWakeLockHolder(): WakeLockHolder {
  let lock: WakeLockSentinel | null = null;
  let wanted = false;
  let requesting = false;
  let disposed = false;

  const acquire = async () => {
    if (disposed) return;
    wanted = true;
    if (!('wakeLock' in navigator) || lock || requesting) return;
    requesting = true;
    try {
      const l = await navigator.wakeLock.request('screen');
      if (!wanted) { l.release().catch(() => {}); return; }   // 待っている間に離すと言われた
      lock = l;
      l.addEventListener('release', () => { if (lock === l) lock = null; });
    } catch { /* 使えない・断られた */ } finally { requesting = false; }
  };

  const release = () => {
    wanted = false;
    if (lock) { const l = lock; lock = null; l.release().catch(() => {}); }
  };

  const onVisibility = () => {
    if (document.visibilityState === 'visible' && wanted && lock === null) void acquire();
  };
  document.addEventListener('visibilitychange', onVisibility);

  return {
    acquire: () => { void acquire(); },
    release,
    dispose: () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      release();
    },
  };
}
