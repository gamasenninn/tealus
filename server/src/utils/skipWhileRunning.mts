/**
 * 周回の重なりを防ぐ (2026-12-03 見直し A-5)。前の周がまだ走っていれば、その回は飛ばす (onSkip だけ呼ぶ)。
 * ★ 失敗した周のあとも旗は下ろす (止まりっぱなしにしない)。失敗はそのまま呼ぶ側へ返す
 * ★ onSkip には「続けて何回飛ばしたか」を渡す (改善ループ 149)。前の周が固まると、以後ずっと黙って飛ばし続ける形だった。
 *   呼ぶ側が回数を見て warn にできる (skipNotice)
 */
export function skipWhileRunning(fn: () => Promise<unknown>, onSkip?: (streak: number) => void): () => Promise<void> {
  let running = false;
  let streak = 0;
  return async () => {
    if (running) { streak += 1; onSkip?.(streak); return; }
    running = true;
    try {
      await fn();
    } finally {
      running = false;
      streak = 0;
    }
  };
}

interface SkipLogger { debug: (line: string) => unknown; warn: (line: string) => unknown }

/**
 * 飛ばした回の記録。ふだんは debug、続けて warnAt 回になったら warn (その後も warnAt 回ごと)。
 * ★ 改善ループ 149: 見張り・トリガーの 1 周が (DB や投稿の待ちで) 戻らないと、全部の見張りと定時の便が止まるのに、
 *   記録は debug の「飛ばします」だけで、本番の既定 (info) では見えなかった
 */
export function skipNotice(tag: string, warnAt: number, intervalText: string, log: SkipLogger): (streak: number) => void {
  return (streak) => {
    if (streak > 0 && streak % warnAt === 0) {
      log.warn(`[${tag}] 前の周が終わらないまま、続けて ${streak} 回飛ばしました (${intervalText}ごと)。周が固まっているおそれがあります (DB・投稿の待ち)`);
    } else {
      log.debug(`[${tag}] 前の周がまだ終わっていないので、この周は飛ばします`);
    }
  };
}
