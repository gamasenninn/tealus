import type { Socket, Server } from 'socket.io';
import { runAsSystem } from '../../db/userContext.mts';
import { logger } from '../../utils/logger.mts';
import { pool } from '../../db/pool.mts';
import { sendPushToUser } from '../../services/push.mts';
import * as capabilityWatcher from '../../services/capabilityWatcher.mts';
import { getOnlineUserIds } from '../presence.mts';
import { isStaleCall } from '../staleCall.mts';
import { isRoomMember } from '../../services/roomMembership.mts';
import { isUuid } from '../../utils/uuid.mts';
import { insertSystemMessage } from '../../services/systemMessage.mts';
import { getIo } from '../../io-registry.mts';
import { errorText } from '../../utils/logFormat.mts';
import { callStartLimiter } from '../callStartLimit.mts';

/**
 * Handle call events (notification + history + status)
 * mediasoup signaling is handled by rtc-server independently.
 *
 * 通話状態:
 *   なし → 待機中（1人）→ 通話中（2人以上）→ なし（全員退出）
 *
 * メッセージ:
 *   開始時に1通、終了時に1通のみ
 */

interface ActiveCall {
  participants: Set<string>;
  startedBy: string;
}

// 通話中ルームの管理: roomId -> { participants: Set<userId>, startedBy }
export const activeCalls = new Map<string, ActiveCall>();

async function insertCallMessage__inner(roomId: string, senderId: string, content: string): Promise<void> {
  try {
    // ★ 付随処理は announcePost から (docs/07 §5.1、#2)。名前は付けない (移す前と同じ)。INSERT は services/systemMessage に寄せた (リファクタリングループ 20)
    await insertSystemMessage(roomId, content, getIo(), senderId, { displayName: null });
  } catch (err) {
    logger.error('insertCallMessage error:', err);
  }
}

function broadcastCallStatus(roomId: string, io: Server): void {
  const call = activeCalls.get(roomId);
  if (!call) {
    io.to(roomId).emit('call:status', { roomId, active: false, count: 0 });
  } else {
    io.to(roomId).emit('call:status', {
      roomId,
      active: true,
      count: call.participants.size,
      // 1人=待機中、2人以上=通話中
      state: call.participants.size >= 2 ? 'active' : 'waiting',
    });
  }
}

export function registerCallHandler(socket: Socket, io: Server): void {
  // 通話開始 or 途中参加
  socket.on('call:start', async (data: { roomId?: unknown; join?: unknown } | null) => {
    const roomId = data?.roomId as string;
    // ★ #535 着信への応答は join: true。「続いている通話に入る」だけで、通話が無ければ新しく始めない
    //   (発信者が切った直後に応答が届くと、応答側が 1 人で「待機中」になり、発信者に着信画面が出た)
    const joinOnly = data?.join === true;
    logger.debug(`call:start user=${socket.user.id} room=${roomId}`);

    // Defense: rtc-server 不可時は reject (古い client / race condition 保護)
    if (!capabilityWatcher.getState()) {
      logger.info(`call:start rejected: realtime voice unavailable (user=${socket.user.id} room=${roomId})`);
      socket.emit('call:rejected', {
        roomId,
        userName: 'システム',
        reason: 'realtime_voice_unavailable',
        message: '通話機能は現在利用できません (rtc-server 未起動)',
      });
      return;
    }

    try {
      // ★ メンバーでなければ何もしない (以前は部屋の ID だけで、投稿・着信・通知まで動いた)
      if (!(await isRoomMember(roomId, socket.user.id))) return;

      let existing = activeCalls.get(roomId);
      // ★ 改善ループ 164: 誰もつながっていない残りの通話は、片付けてから新しく始める (socket/staleCall.mts)
      // ★ 改善ループ 167: 新しく掛けるときは掛けた本人を数えない (アプリを落として開き直した本人が台帳に残っていると、
      //   本人はつながっているので片付かず、相手に着信が出なかった)。途中参加 (join) では本人も数える
      const others = joinOnly ? existing?.participants : new Set([...(existing?.participants ?? [])].filter((id) => id !== socket.user.id));
      if (existing && others && isStaleCall(others, getOnlineUserIds())) {
        logger.info(`call:start: 誰もつながっていない残りの通話を片付けました (room=${roomId} participants=${existing.participants.size})`);
        activeCalls.delete(roomId);
        existing = undefined;
        broadcastCallStatus(roomId, io);   // ★ 改善ループ 167: 片付けた直後に join で戻る道でも「通話中」の表示を消す
      }
      if (!existing && joinOnly) {
        logger.info(`call:start(join) ignored: no active call (user=${socket.user.id} room=${roomId})`);
        return;
      }

      if (existing) {
        // 既に通話中 → 着信通知なし、そのまま参加
        existing.participants.add(socket.user.id);
        broadcastCallStatus(roomId, io);
        return;
      }

      // ★ フォーム 9 番 A (12-12): 新しく始めるのは 1 人 1 分 6 回まで (開始の投稿と全員への着信・通知を出すため)。
      //   途中参加・応答 (上の existing) は数えない
      if (!callStartLimiter.allow(socket.user.id)) {
        logger.warn(`call:start rejected: too many starts (user=${socket.user.id} room=${roomId})`);
        socket.emit('call:rejected', {
          roomId,
          userName: 'システム',
          reason: 'too_many_starts',
          message: '通話の開始が続いています。少し待ってから掛け直してください',
        });
        return;
      }

      // 新規通話開始
      activeCalls.set(roomId, {
        participants: new Set([socket.user.id]),
        startedBy: socket.user.id,
      });

      // DM の場合のみ着信モーダルを送る。グループはステータス表示のみ
      const roomResult = await pool.query<{ type: string }>('SELECT type FROM rooms WHERE id = $1', [roomId]);
      const roomType = roomResult.rows[0]?.type;

      if (roomType === 'direct') {
        const result = await pool.query<{ user_id: string }>(
          'SELECT user_id FROM room_members WHERE room_id = $1 AND user_id != $2',
          [roomId, socket.user.id]
        );
        for (const row of result.rows) {
          io.to(`user:${row.user_id}`).emit('call:incoming', {
            roomId,
            callerId: socket.user.id,
            callerName: socket.user.display_name,
          });
          // ★ 12-13 フォーム 7: つながっていてもプッシュを送る。以前はどこか 1 台 (会社の PC など) がつながっていると送らず、
          //   その場にいないとスマホが鳴らなかった。画面の着信とスマホの通知が両方出るのは受け入れる (おまかせを受けて本体班が決めた)
          sendPushToUser(row.user_id, {
            title: '📞 着信',
            body: `${socket.user.display_name} からの通話`,
            data: { roomId, type: 'call' },
          });
        }
      }

      // 開始メッセージ（1通のみ）
      await insertCallMessage(roomId, socket.user.id, `📞 ${socket.user.display_name} が通話を開始しました`);
      broadcastCallStatus(roomId, io);
    } catch (err) {
      logger.error('call:start error:', err);
    }
  });

  // 通話拒否 → 発信者に通知
  socket.on('call:reject', async (data: { roomId?: unknown; callerId?: unknown } | null) => {
    const roomId = data?.roomId as string;
    const callerId = data?.callerId as string;
    logger.debug(`call:reject user=${socket.user.id} room=${roomId} caller=${callerId}`);
    // ★ その部屋でいま通話に入っている人にだけ、その部屋のメンバーから返せる
    if (!activeCalls.get(roomId)?.participants.has(callerId)) return;
    try {
      if (!(await isRoomMember(roomId, socket.user.id))) return;
    } catch (err) {
      logger.error('call:reject error:', errorText(err));
      return;
    }
    io.to(`user:${callerId}`).emit('call:rejected', {
      roomId,
      userId: socket.user.id,
      userName: socket.user.display_name,
    });

    // ★ 拒否された発信側の画面は通話を閉じるが call:end を送らない。発信者だけが残った通話はここで終える
    //   (2026-10-09: 部屋が「待機中」のまま本体の再起動まで残った。古いビルドの端末でも直るようサーバーで)
    //   ★ 2 人以上いる通話は終えない (別の端末で応答済みの人が、残っていた着信の画面から拒否した場合)
    const call = activeCalls.get(roomId);
    if (call && call.participants.size === 1 && call.participants.has(callerId)) {
      activeCalls.delete(roomId);
      await insertCallMessage(roomId, callerId, `📞 通話が終了しました`);
      broadcastCallStatus(roomId, io);
    }
  });

  // 通話終了（個人の退出）
  socket.on('call:end', async (data: { roomId?: unknown } | null) => {
    const roomId = data?.roomId as string;
    logger.debug(`call:end user=${socket.user.id} room=${roomId}`);
    try {
      const call = activeCalls.get(roomId);
      // ★ 通話に入っている人 (途中で部屋から外された人も含む) か、メンバーだけ。それ以外は何も流さない
      if (!call?.participants.has(socket.user.id) && !(await isRoomMember(roomId, socket.user.id))) return;
      if (call) {
        call.participants.delete(socket.user.id);

        if (call.participants.size === 0) {
          // 最後の人が退出 → 通話終了
          activeCalls.delete(roomId);
          await insertCallMessage(roomId, socket.user.id, `📞 通話が終了しました`);
        }
        broadcastCallStatus(roomId, io);
      }

      // 他メンバーに退出を通知（着信モーダルのクリア用）
      const result = await pool.query<{ user_id: string }>(
        'SELECT user_id FROM room_members WHERE room_id = $1 AND user_id != $2',
        [roomId, socket.user.id]
      );
      for (const row of result.rows) {
        io.to(`user:${row.user_id}`).emit('call:ended', {
          roomId,
          userId: socket.user.id,
        });
      }
    } catch (err) {
      logger.error('call:end error:', err);
    }
  });

  // ルームの通話状態を問い合わせ
  socket.on('call:getStatus', async (data: { roomId?: unknown } | null) => {
    // ★ null が例外になっていた (2026-10-01)
    const roomId = data?.roomId as string;
    // ★ #483 メンバーである部屋だけ答える (以前はどの部屋でも、通話中か・何人かを答えていた)
    if (!isUuid(roomId)) return;
    // ★ DB が失敗しても未処理の reject にしない (改善ループ 15 回目。read.mts は try の中、ここだけ外だった)
    try {
      if (!(await isRoomMember(roomId, socket.user.id))) return;
    } catch (err) {
      logger.error(`call:getStatus のメンバー確認に失敗: user=${socket.user.id} room=${roomId}: ${errorText(err)}`);
      return;
    }
    const call = activeCalls.get(roomId);
    socket.emit('call:status', {
      roomId,
      active: !!call,
      count: call ? call.participants.size : 0,
      state: call ? (call.participants.size >= 2 ? 'active' : 'waiting') : null,
    });
  });
}

// ─── #673 RLS (docs/17 §3.4): 他人の行を読む・書く知らせは、人のいない仕事の口座で流す ───
function insertCallMessage(...args: Parameters<typeof insertCallMessage__inner>): ReturnType<typeof insertCallMessage__inner> { return runAsSystem(() => insertCallMessage__inner(...args)); }
