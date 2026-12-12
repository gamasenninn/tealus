/**
 * 通話を新しく始める回数を、人ごとに数えて抑える (2026-12-12 改善ループのフォーム 9 番 A)。
 *
 * ★ 新しい通話は「開始」の投稿と、部屋の人への着信・プッシュ通知を出す。call:start の連打に歯止めが無く、
 *   1 人が部屋の全員へ通知を出し続けられた (実際の最大はこの 12 日で 1 分 3 回)。
 * ★ 数えるのは「新しく始めた」回だけ。続いている通話に入る (途中参加・着信への応答) は数えない。断った回も数えない。
 * ★ プロセスの中だけで覚える。古い記録は数えるたびに捨てる。
 */
export interface CallStartLimiter {
  allow(userId: string, now?: number): boolean;
  /** テスト用: 覚えている人の数 */
  size(): number;
}

export function createCallStartLimiter(max: number, windowMs: number): CallStartLimiter {
  const starts = new Map<string, number[]>();
  const prune = (now: number) => {
    for (const [k, ts] of starts) {
      const kept = ts.filter((t) => now - t < windowMs);
      if (kept.length) starts.set(k, kept); else starts.delete(k);
    }
  };
  return {
    allow(userId, now = Date.now()) {
      prune(now);
      const ts = starts.get(userId) ?? [];
      if (ts.length >= max) return false;
      ts.push(now);
      starts.set(userId, ts);
      return true;
    },
    size: () => starts.size,
  };
}

/** 本番の歯止め: 1 人 1 分 6 回 */
export const callStartLimiter = createCallStartLimiter(6, 60_000);
