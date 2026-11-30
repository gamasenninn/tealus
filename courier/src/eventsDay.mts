/**
 * 出来事の記録のファイル名の日付 (改善ループ 143)。
 * ★ 機械の暦 (この機械は日本時間) で切る。以前は toISOString (UTC) で、日本の 0〜9 時の出来事が前の日のファイルに入り、
 *   朝に「今日の deliver-failed」を探すと見つからなかった。本体・agent-server のログも機械の暦で日を切っている
 */
export function eventsDay(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
}
