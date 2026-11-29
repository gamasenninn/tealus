/**
 * 改善ループ 141: Light v2 (本番のアシスタント) の指示文に今日の日付を入れる。
 * ★ v2 には「今の時刻」を知る道具が無く (get_current_time は v1 だけ)、タスクの期限を「明日まで」「金曜まで」から
 *   日付に直すとき、今日を見当で決めるかシェルで date を打っていた。機械が UTC だと日本の 0〜9 時に前の日になる。
 * 時間帯は Asia/Tokyo 固定 (lightTools の get_current_time・期限の「日本の日付」(docs/16) と同じ)
 */
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

export function todayLine(now: Date = new Date()): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
    }).formatToParts(now).map((p) => [p.type, p.value]),
  );
  const wd = WEEKDAYS[['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday)];
  return `今日は ${parts.year}-${parts.month}-${parts.day} (${wd}) ${parts.hour}:${parts.minute} (日本時間)。「明日」「金曜まで」などはこの日付から数える`;
}
