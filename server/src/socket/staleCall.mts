/**
 * 通話の台帳に残った「誰もつながっていない通話」を見分ける (改善ループ 164)。
 *
 * ★ 通話中にアプリを落とす・親の画面を閉じると call:end が来ず、台帳に人が残る。その部屋は本体の再起動まで
 *   「通話中」のままで、次に掛けても既存の通話への参加として扱われ、開始の投稿・着信・通知が出なかった。
 * ★ 切断のたびに外すと、通話の画面 (rtc) だけ生きていて本体との接続が一時的に切れた人を外してしまうので、
 *   **新しく掛けるときに**、残っている人が 1 人もつながっていなければ残り物とみなす。
 */
export function isStaleCall(participants: Iterable<string>, onlineUserIds: Iterable<string>): boolean {
  const online = new Set(onlineUserIds);
  for (const id of participants) if (online.has(id)) return false;
  return true;
}
