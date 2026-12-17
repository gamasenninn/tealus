/**
 * モニター画面の socket を「出してよい部屋」だけに入れておく (docs/19 §4.3、#693、2026-12-17)。
 *
 * ★ モニターの socket は接続のとき auth.monitor = true を渡す。本体はそれを全部屋に入れず (管理者でも)、
 *   db/queries/monitorScope.mts の部屋だけに入れる。印として MONITOR_SOCKETS の部屋に入れ、socket.data に持ち主を持つ。
 * ★ ふつうの socket と同じく `user:<id>` にも入れる (無効化・パスワードの入れ直しで切る道がそこを使うため)。
 *   そのため `user:<id>` へ部屋を足す所 (roomJoined) はモニターの socket を除いて足し、ここで範囲を見て入れ直す。
 */
import type { Server } from 'socket.io';
import { runAsSystem } from '../db/userContext.mts';
import { listMonitorRooms, monitorViewersOfRoom } from '../db/queries/monitorScope.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

export const MONITOR_SOCKETS = 'monitor-sockets';
/** モニターの画面に「入っている部屋が変わった」を知らせる知らせ (中身は部屋の ID だけ) */
export const MONITOR_ROOMS_CHANGED = 'monitor:rooms-changed';

/**
 * つないだモニターの socket を、その人の出してよい部屋に入れる。
 * ★ 監査 (好み): 一覧を読んでいる間に「出さない」へ切り替わると、古い一覧で入ってしまう。入れたあとにもう一度読み、外れた部屋から出す
 */
export async function joinMonitorRooms(socket: { join: (r: string) => void; leave: (r: string) => void }, userId: string): Promise<number> {
  const rooms = await runAsSystem(() => listMonitorRooms(userId));
  for (const r of rooms) socket.join(r.id);
  const again = new Set((await runAsSystem(() => listMonitorRooms(userId))).map((r) => r.id));
  for (const r of rooms) if (!again.has(r.id)) socket.leave(r.id);
  return again.size;
}

/**
 * 部屋 1 つについて、つないでいるモニターの socket の出入りを今の決まりに合わせる。
 * 呼ぶ所: 人が部屋に入った (roomJoined)・「出さない」を切り替えた (PUT /api/rooms/:id)。
 * ★ 抜けた・外された人は `user:<id>` ごと socketsLeave されるので、ここを呼ばなくても出る
 */
export async function syncMonitorSocketsForRoom(io: Server, roomId: string): Promise<void> {
  try {
    const sockets = await io.in(MONITOR_SOCKETS).fetchSockets();
    if (sockets.length === 0) return;
    const viewers = new Set(await runAsSystem(() => monitorViewersOfRoom(roomId)));
    for (const s of sockets) {
      const uid = (s.data as { userId?: string }).userId;
      const want = !!uid && viewers.has(uid);
      if (want === s.rooms.has(roomId)) continue;
      if (want) s.join(roomId); else s.leave(roomId);
      // ★ 監査 (3): 出入りが変わった画面に知らせる (画面は部屋の一覧と直近を取り直し、外れた部屋の行を落とす)
      s.emit(MONITOR_ROOMS_CHANGED, { room_id: roomId });
    }
  } catch (err) {
    logger.warn(`[monitor] モニターの socket の部屋を合わせられませんでした room=${roomId}: ${errorText(err)}`);
  }
}
