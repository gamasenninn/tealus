/**
 * 周回の重なりを防ぐ (2026-12-03 見直し A-5)。前の周がまだ走っていれば、その回は飛ばす (onSkip だけ呼ぶ)。
 * ★ 失敗した周のあとも旗は下ろす (止まりっぱなしにしない)。失敗はそのまま呼ぶ側へ返す
 */
export function skipWhileRunning(fn: () => Promise<unknown>, onSkip?: () => void): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) { onSkip?.(); return; }
    running = true;
    try {
      await fn();
    } finally {
      running = false;
    }
  };
}
