/**
 * 部屋から人が抜けた (自分で抜けた・外された) ことを部屋に知らせる (構造改善 6-6 の 2 歩目、2026-12-03)。
 * ★ 知らせと、その人の接続中の端末をこの部屋の配信から抜くことは対。DB から消すだけだと、つなぎ直すまで届き続ける
 *   (以前は routes/members.mts の 2 か所に同じ 2 行の写しがあった)
 */
import type { Server } from 'socket.io';

export function announceMemberRemoved(io: Server, roomId: string, userId: string): void {
  io.to(roomId).emit('member:removed', { room_id: roomId, user_id: userId });
  io.in(`user:${userId}`).socketsLeave(roomId);
  // ★ #693 監査 (3): その人のモニターの画面にも知らせる (一覧を取り直し、外れた部屋の行を落とす)。チャットの画面は受け取らない知らせ
  io.to(`user:${userId}`).emit('monitor:rooms-changed', { room_id: roomId });
}
