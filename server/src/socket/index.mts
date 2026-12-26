import jwt from 'jsonwebtoken';
import { issuedBeforePasswordChange } from '../utils/passwordChanged.mts';
import type { Server } from 'socket.io';
import { clientLabel, buildLabel } from './clientLabel.mts';
import { logger } from '../utils/logger.mts';
import { pool } from '../db/pool.mts';
import { JWT_SECRET } from '../middleware/auth.mts';
import { isAdmin, isGuest } from '../utils/permissions.mts';
import { registerMessageHandler } from './handlers/message.mts';
import { registerReadHandler } from './handlers/read.mts';
import { registerTypingHandler } from './handlers/typing.mts';
import { registerCallHandler } from './handlers/call.mts';
import { setViewing, removeSocket } from './viewingRooms.mts';
import { addOnlineSocket, removeOnlineSocket, getOnlineUserIds } from './presence.mts';
import type { SocketUser } from '../types.mts';
import { errorText } from '../utils/logFormat.mts';
import { socketAuthRejectLine } from './authReject.mts';
import { isUuid } from '../utils/uuid.mts';
import { runAsUser } from '../db/userContext.mts';
import { isRoomMember } from '../services/roomMembership.mts';
import { isDeviceId, setActiveDevice, releaseActiveDevice, activeDevicesOf } from './activeDevice.mts';
import { MONITOR_SOCKETS, joinMonitorRooms } from '../services/monitorSockets.mts';

const GUEST_ROOM = 'role:guest';

// ★ オンラインの人の台帳は presence.mts (構造レビュー 1 回目の 5。通話の部品との import の輪を切った)。
//   getOnlineUserIds は今までどおりここからも取れる (routes/users が使う)
export { getOnlineUserIds };

// UUID validation (= 6/9 DoS crash fix、client から non-UUID で room:join 送られて
// pool.query が Postgres 22P02 throw → unhandledRejection で process exit していた)

/**
 * ★ #498 つながっている socket が持つ利用者の表示名・アイコンを書き換える。
 *   socket はつながったときに読んだ値を持ち続けるので、プロフィールを変えても
 *   読み込み直すまで古い名前で投稿が配られていた (入力中の表示なども同じ値を使う)
 */
export function refreshSocketUser(io: Server, userId: string, patch: Partial<Pick<SocketUser, 'display_name' | 'avatar_url'>>): void {
  for (const s of io.of('/').sockets.values()) {
    if (s.user?.id === userId) Object.assign(s.user, patch);
  }
}

export function setupSocketHandlers(io: Server): void {
  // Authentication middleware
  // ★ 下の 3 つの文言 (トークンが無い・無効・ユーザーが見つからない) で、外の使い手 (tealk) が鍵切れを見分けている。
  //   変えるときは先に知らせる (docs/07 §7.1)
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    if (!token) {
      return next(new Error('認証トークンがありません'));
    }

    let decoded: { id: string; iat?: number; auth_at?: number };
    try {
      decoded = jwt.verify(token, JWT_SECRET) as { id: string; iat?: number; auth_at?: number };
    } catch (err) {
      // ★ 改善ループ 47: 断った理由を残す (期限切れの入り直しが REST の 401 にしか見えていなかった)
      logger.info(socketAuthRejectLine(err, token, clientLabel(socket.handshake, socket.conn.transport?.name)));
      return next(new Error('トークンが無効です'));
    }
    // ★ DB の失敗は「トークンが無効」にしない。画面はその文言でログイン画面へ落とす (HTTP の authenticate と同じ)
    try {
      const result = await pool.query<SocketUser & { password_changed_at?: Date | null }>(
        'SELECT id, login_id, display_name, avatar_url, role, password_changed_at FROM users WHERE id = $1 AND is_active = true',
        [decoded.id]
      );
      if (result.rows.length === 0) {
        return next(new Error('ユーザーが見つかりません'));
      }
      // ★ 12-13 フォーム 9: 管理者がパスワードを入れ直す前のログインの鍵は断る (REST の authenticate と同じ)
      const { password_changed_at: pwChangedAt, ...socketUser } = result.rows[0];
      if (issuedBeforePasswordChange(decoded, pwChangedAt)) {
        logger.info(`[socket] 断りました reason=password-reset user=${decoded.id.slice(0, 8)}`);
        return next(new Error('トークンが無効です'));
      }
      socket.user = socketUser as SocketUser;
      next();
    } catch (err) {
      logger.error('[socket] ユーザーの読み込みに失敗:', err instanceof Error ? err.message : err);
      next(new Error('サーバーエラーが発生しました'));
    }
  });

  io.on('connection', (socket) => {
    logger.info(`Client connected: ${socket.user.display_name} (${socket.id}) ${clientLabel(socket.handshake, socket.conn.transport?.name)} ${buildLabel(socket.handshake.auth)}`);

    const userId = socket.user.id;

    // #673 RLS: イベントの処理は「この人」として DB を読む (socket.io は next の後 nextTick で配るので、文脈が引き継がれる)
    socket.use((_packet, next) => runAsUser(userId, () => next()));

    // Join user-specific room (for targeted events like stamp generation)
    socket.join(`user:${userId}`);
    // ★ 在席をゲストに流さないための印 (改善ループ 13 回目。REST の /api/users/online もゲストには 403)
    if (isGuest(socket.user)) socket.join(GUEST_ROOM);

    // ★ #693 モニター画面の socket (docs/19 §4.3): 管理者でも全部屋に入れず、出してよい部屋だけ。画面からの room:join も受けない
    const isMonitor = socket.handshake.auth?.monitor === true;
    if (isMonitor) {
      socket.data.monitor = true;
      socket.data.userId = userId;
      socket.join(MONITOR_SOCKETS);
      runAsUser(userId, () => joinMonitorRooms(socket, userId))
        .then((n) => logger.debug(`[monitor] ${socket.user.display_name} のモニターを ${n} 部屋に入れました`))
        .catch((err) => logger.warn(`[socket] モニターの socket ${userId} を部屋に入れられませんでした: ${errorText(err)}`));
    }

    // Admin: join all rooms for dashboard monitoring
    if (isAdmin(socket.user) && !isMonitor) {
      pool.query<{ id: string }>('SELECT id FROM rooms').then(result => {
        for (const r of result.rows) {
          socket.join(r.id);
        }
        // ★ debug (改善ループ 16 回目)。接続のたびに出て、info の 15% (7 日 1,683 行) を占めていた
        logger.debug(`Admin ${socket.user.display_name} joined all ${result.rows.length} rooms for monitoring`);
      }).catch((err) => logger.warn(`[socket] 管理者 ${userId} を全部屋に入れられませんでした (管理画面の見張りが一部見えない): ${errorText(err)}`));   // ★ 12-03 見直し A-4
    }

    // Track online status
    if (addOnlineSocket(userId, socket.id)) {
      socket.broadcast.except(GUEST_ROOM).emit('user:online', { user_id: userId });
    }

    // Room join/leave
    socket.on('room:join', async (roomId: unknown) => {
      if (isMonitor) return;   // ★ #693 モニターの socket が入る部屋は本体が決める
      // 6/9 DoS crash fix: 非 UUID は早期 reject (= Postgres 22P02 throw 防止)
      if (!isUuid(roomId)) {
        logger.debug(`room:join reject: invalid uuid '${roomId}' from user=${socket.user.display_name}`);
        return;
      }
      // ★ 改善ループ 150: もう入っている部屋なら何もしない。画面はつなぎ直しのたびに全部屋へ入り直し、管理者は本体が先に全部屋へ入れているので、
      //   入っている部屋の確かめ直し (DB) と debug の行が 1 日 1.3 万回出ていた。外された人は本体がその場で部屋から出すので、ここには残らない
      if (socket.rooms.has(roomId)) return;
      try {
        if (await isRoomMember(roomId, socket.user.id)) {
          socket.join(roomId);
          logger.debug(`room:join user=${socket.user.display_name} room=${roomId}`);
        }
      } catch (err) {
        // 6/9 DoS crash fix: async handler 内 throw を catch (= 個別 safety net、global は app.mts)
        const message = errorText(err);
        logger.error(`room:join error user=${socket.user.display_name} room=${roomId}: ${message}`);
      }
    });

    socket.on('room:leave', (roomId: unknown) => {
      // 6/9 DoS crash fix: 非 UUID は silent skip (= socket.leave は throw しないが念のため early return)
      if (!isUuid(roomId)) return;
      socket.leave(roomId);
    });

    // #475 その部屋を開いていて人が使っている (画面が見えていて・窓が選ばれていて・最近触った、2026-11-23) 間だけ viewing: true が届く。通知の送り先から外すのに使う
    // ★ 影響するのは自分への通知だけなので、メンバーかどうかは確かめない (形だけ確かめる)
    socket.on('room:viewing', (data: unknown) => {
      const d = data as { room_id?: unknown; viewing?: unknown } | null;
      if (!d || !isUuid(d.room_id) || typeof d.viewing !== 'boolean') return;
      setViewing(socket.id, userId, d.room_id, d.viewing);
    });

    // 2026-12-10 読み上げは最後に触った端末だけ (小野さん判断 B、docs/07 §3.4)。★ 12-12 から部屋ごと (フォーム 4 番 A)
    // つないだら、いま覚えている部屋ごとの目印を渡す。device_id: null は古い画面 (人ごとの目印) 向け = 今までどおり全部鳴る
    socket.emit('device:active', { device_id: null, rooms: activeDevicesOf(userId) });
    socket.on('device:active', (data: unknown) => {
      const d = data as { device_id?: unknown; room_id?: unknown } | null;
      if (!d || !isDeviceId(d.device_id) || !isUuid(d.room_id)) return;   // ★ 部屋の無い知らせ (古い画面) は捨てる
      setActiveDevice(userId, d.room_id, d.device_id);
      io.to(`user:${userId}`).emit('device:active', { device_id: d.device_id, room_id: d.room_id });
    });
    // 部屋を離れた端末は手放す (目印がその端末のときだけ)。切れた (閉じた) ときは手放さない (フォーム 5 番 A)
    socket.on('device:release', (data: unknown) => {
      const d = data as { device_id?: unknown; room_id?: unknown } | null;
      if (!d || !isDeviceId(d.device_id) || !isUuid(d.room_id)) return;
      if (releaseActiveDevice(userId, d.room_id, d.device_id)) {
        io.to(`user:${userId}`).emit('device:active', { device_id: null, room_id: d.room_id });
      }
    });

    // Register handlers
    registerMessageHandler(socket, io);
    registerReadHandler(socket);
    registerTypingHandler(socket);
    registerCallHandler(socket, io);

    // Disconnect
    socket.on('disconnect', (reason) => {
      // ★ 改善ループ 149: 切れた理由とつながっていた秒数も残す (短い接続をくり返す端末があっても、理由が記録に無かった)
      const seconds = Math.round((Date.now() - new Date(socket.handshake.time).getTime()) / 1000);
      logger.info(`Client disconnected: ${socket.user.display_name} (${socket.id}) reason=${reason} after=${Number.isFinite(seconds) ? seconds : '?'}s`);
      removeSocket(socket.id);   // #475 見ていた部屋も消す

      if (removeOnlineSocket(userId, socket.id)) {
        socket.broadcast.except(GUEST_ROOM).emit('user:offline', { user_id: userId });
      }
    });
  });
}
