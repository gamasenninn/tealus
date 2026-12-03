/**
 * オンラインの人の台帳: 利用者 id → つながっている socket の id の集まり (構造レビュー 1 回目の 5、2026-12-03)
 *
 * ★ 以前は socket/index.mts の中にあり、通話の部品 (handlers/call.mts) が index から読んでいた。
 *   index は call を import するので import の輪になっていた。台帳だけをここへ出し、index と call の両方がここを読む
 * ★ 1 台・1 プロセスの前提 (メモリの上の台帳)。複数台にするなら作り直す (docs/03)
 */
const onlineUsers = new Map<string, Set<string>>();

/** socket を台帳に足す。その人の 1 本目なら true (= 新しくオンラインになった。user:online を配る) */
export function addOnlineSocket(userId: string, socketId: string): boolean {
  let sockets = onlineUsers.get(userId);
  const first = !sockets;
  if (!sockets) {
    sockets = new Set();
    onlineUsers.set(userId, sockets);
  }
  sockets.add(socketId);
  return first;
}

/** socket を台帳から外す。その人の最後の 1 本だったら true (= オフラインになった。user:offline を配る) */
export function removeOnlineSocket(userId: string, socketId: string): boolean {
  const sockets = onlineUsers.get(userId);
  if (!sockets || !sockets.delete(socketId)) return false;
  if (sockets.size > 0) return false;
  onlineUsers.delete(userId);
  return true;
}

export function getOnlineUserIds(): string[] {
  return Array.from(onlineUsers.keys());
}

/** テスト用: 台帳を空にする */
export function resetPresenceForTest(): void {
  onlineUsers.clear();
}
