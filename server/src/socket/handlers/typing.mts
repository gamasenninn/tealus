import type { Socket } from 'socket.io';
import { isUuid } from '../../utils/uuid.mts';

/**
 * Handle typing:start and typing:stop events
 */
export function registerTypingHandler(socket: Socket): void {
  // ★ 自分がいま入っている部屋にだけ流す (room:join はメンバーだけが入れる。外されたら抜ける)
  // ★ 改善ループ 159: socket は人ごと・役割ごとの部屋にも入っているので、トークの部屋 (UUID) に限る
  socket.on('typing:start', (room_id: unknown) => {
    if (!isUuid(room_id) || !socket.rooms.has(room_id)) return;
    socket.to(room_id).emit('typing:start', {
      room_id,
      user_id: socket.user.id,
      display_name: socket.user.display_name,
    });
  });

  socket.on('typing:stop', (room_id: unknown) => {
    if (!isUuid(room_id) || !socket.rooms.has(room_id)) return;
    socket.to(room_id).emit('typing:stop', {
      room_id,
      user_id: socket.user.id,
    });
  });
}
