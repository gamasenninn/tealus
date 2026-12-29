import { logger } from '../utils/logger.mts';
import { runAsSystem } from '../db/userContext.mts';
import webpush from 'web-push';
import { pool } from '../db/pool.mts';
import { viewingUserIds } from '../socket/viewingRooms.mts';
import { errorText } from '../utils/logFormat.mts';
import type { PushSubscriptionRow } from '../types.mts';

/**
 * VAPID の連絡先 (subject) の点検。問題が無ければ null (2026-09-27)
 * ★ 本番で Apple 宛てが全部 403 {"reason":"BadJwtToken"} だった。連絡先が既定値の
 *   `mailto:admin@tealus.local` で、Apple は実在しないドメイン (.local / localhost) を受け付けない。
 *   403 の理由をログに出すまで気づけなかったので、起動時に言う。
 */
export function vapidSubjectProblem(subject: string | undefined): string | null {
  if (!subject) return 'VAPID_SUBJECT が未設定です (既定の mailto:admin@tealus.local では Apple (iPhone) に届きません)';
  let host: string;
  if (subject.startsWith('mailto:')) host = subject.slice(7).split('@')[1] ?? '';
  else if (subject.startsWith('https:')) {
    try { host = new URL(subject).hostname; } catch { host = ''; }
  } else return `VAPID_SUBJECT は mailto: か https: で始めてください (現在の形では送り先に断られます)`;
  host = host.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) {
    return 'VAPID_SUBJECT の連絡先が実在しないドメインです。Apple (iPhone) への通知が 403 BadJwtToken で断られます。実在するメールアドレスか https の URL にしてください';
  }
  return null;
}

// Configure VAPID keys (set in .env)
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  const problem = vapidSubjectProblem(process.env.VAPID_SUBJECT);
  if (problem) logger.warn(`[push] ${problem}`);
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@tealus.local',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

/** 通知ペイロード { title, body, data } */
export interface PushPayload {
  title: string;
  [key: string]: unknown;
}

/** push_subscriptionsテーブルの行 */

/**
 * SPIKE (5/12): user の全 room 未読合計を計算 (App Badge 用)。
 * Badging API は home icon 上に未読数を表示する PWA 機能、push payload に含めて
 * Service Worker で `navigator.setAppBadge(count)` を call する設計。
 */
async function calculateTotalUnreadForUser(userId: string): Promise<number> {
  try {
    // ★ 既読位置はルームごとに先に結合する (2026-09-28)。メッセージ 1 行ごとに引く書き方だと、
    //   索引で「既読より後」に絞れず全メッセージを読んでいた (本番の最大 539ms → 23ms、29 人で数は全員一致)
    const r = await pool.query<{ total: number }>(`
      SELECT COUNT(*)::int AS total
      FROM room_members rm
      LEFT JOIN room_read_cursors rc ON rc.room_id = rm.room_id AND rc.user_id = rm.user_id
      JOIN messages msg ON msg.room_id = rm.room_id
                       AND msg.created_at > GREATEST(rc.last_read_at, rm.joined_at)   -- ★ 既読位置と入った時刻の新しい方から (docs/02)
      WHERE rm.user_id = $1
        AND msg.is_deleted = false
        AND msg.sender_id != $1
        AND msg.type <> 'system'   -- ★ 12-13 フォーム 8: 入退室・通話の知らせは未読に数えない (4 つの口で同じ)
        AND (rm.hidden_at IS NULL OR msg.created_at > rm.hidden_at)   -- ★ 12-13 フォーム 5: 隠した部屋の、隠す前の便は数えない
    `, [userId]);
    return r.rows[0]?.total || 0;
  } catch (err) {
    logger.warn('calculateTotalUnreadForUser failed:', errorText(err));
    return 0;
  }
}

/**
 * プッシュの失敗を 1 行にする (2026-09-27)。
 * ★ Apple 宛ての 403 が続いている (9/26 に 47 回) が、状態コードしか残しておらず、
 *   **相手が返した理由 (本文の reason)** が無いと直し方を決められなかった。
 * ★ 送り先 URL は鍵のようなもの (知っていれば送れる) なので、ホスト名と登録 id だけ書く。
 */
export function describePushFailure(err: unknown, sub: Pick<PushSubscriptionRow, 'id' | 'endpoint' | 'device_name'>): string {
  const e = err as { statusCode?: number; body?: unknown; message?: string };
  let host = '?';
  try { host = new URL(sub.endpoint).host; } catch { /* 壊れた endpoint でもログは書く */ }
  const body = typeof e.body === 'string' ? e.body.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const detail = body || (errorText(err));
  return `Push failed: status=${e.statusCode ?? '-'} reason=${detail || '-'} host=${host} sub=${sub.id.slice(0, 8)} device=${sub.device_name ?? '-'}`;
}

/**
 * Send push notifications to all subscriptions of a user.
 * @param userId - Target user ID
 * @param payload - Notification payload { title, body, data }
 */
async function sendPushToUser__inner(userId: string, payload: PushPayload): Promise<void> {
  try {
    const result = await pool.query<PushSubscriptionRow>(
      // ★ #529 利用停止にした人には送らない (停止は接続を切るが、プッシュは届き続けていた。端末側からは外せない)
      `SELECT ps.* FROM push_subscriptions ps JOIN users u ON u.id = ps.user_id
        WHERE ps.user_id = $1 AND ps.is_active = true AND u.is_active = true`,
      [userId]
    );
    logger.debug(`push: user=${userId} subscriptions=${result.rows.length}`);   // 題 (送り主の名前・部屋名) は書かない (改善ループ 155)
    // ★ 送り先が無ければ未読も数えない (2026-09-28)。数えていた頃は送らない人の分まで集計が走り、
    //   テストでは裏に残ったこの集計が次のテストの TRUNCATE とデッドロックしていた
    if (result.rows.length === 0) return;

    // SPIKE: 全 room 未読合計を計算して payload に追加 (App Badge 用)
    const totalUnread = await calculateTotalUnreadForUser(userId);
    const enrichedPayload = { ...payload, total_unread: totalUnread };

    const notifications = result.rows.map(async (sub) => {
      const pushSubscription = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.p256dh_key,
          auth: sub.auth_key,
        },
      };

      try {
        await webpush.sendNotification(
          pushSubscription,
          JSON.stringify(enrichedPayload),
          // ★ 改善ループ 10 回目の F: 既定は時間切れ無し (相手のサーバが固まると送り終わらない)
          // ★ TTL 1 日 (2026-10-27 小野さん判断)。既定は 4 週間で、電源を切っていた端末に古い通知がまとめて届いた
          { timeout: 10_000, TTL: 86_400 },
        );
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 410 || statusCode === 404) {
          // Subscription expired or invalid — mark inactive
          await pool.query(
            'UPDATE push_subscriptions SET is_active = false, updated_at = now() WHERE id = $1',
            [sub.id]
          );
          // ★ 改善ループ 54: 端末側が購読をやめた・期限切れ = 決まった後始末。error にすると本物の失敗と混ざる
          logger.info(`${describePushFailure(err, sub)} → 宛先を無効にしました`);
          return;
        }
        // ★ 403 はまだ無効にしない —— 理由を見てから決める
        logger.error(describePushFailure(err, sub));
      }
    });

    await Promise.all(notifications);
  } catch (err) {
    logger.error('sendPushToUser error:', err);
  }
}

/**
 * ルームのメンバーに通知を送る。送り手と、その部屋をいま見ている人は除く。
 *
 * ★ #475 (2026-09-29): 以前は「どの端末からでも接続している人」を除いていた (sendPushToOfflineMembers)。
 *   PC を開いたままだとスマホに 1 件も届かなかった。除くのは「その部屋を開いていて画面が見えている人」だけにした。
 * ★ viewing を渡さなければ viewingRooms から引く。呼ぶ側で集合を作らせない (作り間違えると黙って鳴らなくなる)。
 * @param roomId - Room ID
 * @param senderId - Sender's user ID (excluded from push)
 * @param payload - Notification payload
 * @param viewing - その部屋をいま見ている利用者 (テスト以外では渡さない)
 */
async function sendPushToRoomMembers__inner(
  roomId: string, senderId: string, payload: PushPayload,
  viewing: Set<string> = new Set(viewingUserIds(roomId)),
): Promise<void> {
  try {
    const members = await pool.query<{ user_id: string; notification_sound: boolean }>(
      // ★ #463 このルームを鳴らさないにしている人は除く (通話の着信は sendPushToUser を直接呼ぶので影響しない)
      `SELECT rm.user_id, u.notification_sound
         FROM room_members rm JOIN users u ON u.id = rm.user_id
        WHERE rm.room_id = $1 AND rm.user_id != $2 AND rm.push_muted = false
          AND u.is_active = true     -- ★ #529 利用停止にした人は除く
          AND NOT u.is_bot`,         // ★ 10-16 機械には送らない (送り先の 61% が宛先 0 本の機械で、毎回空振りしていた)
      [roomId, senderId]
    );

    for (const member of members.rows) {
      if (!viewing.has(member.user_id)) {
        // ★ 通知音を切っている人には、通知は出して音だけ止める (2026-10-08、iPhone で効くことを確かめた)
        await sendPushToUser(member.user_id, member.notification_sound ? payload : { ...payload, silent: true });
      }
    }
  } catch (err) {
    logger.error('sendPushToRoomMembers error:', err);
  }
}

/**
 * 30 日 (既定) 送り直されない通知の宛先を外す (2026-10-16、改善ループ 7 回目の 3)。
 *
 * ★ 画面はログイン・起動・表に出たとき (6 時間に 1 回まで) に宛先を送り直し、updated_at が進む。
 *   送り直されない宛先は、入れ直し・別のブラウザなどで置き去りになったもの
 *   (開発者 1 人に有効 9 本、1 回の通知で 9〜12 本送っていた)。
 * ★ 外すのは印だけ (削除しない)。その端末で開き直せば送り直しで戻る (routes/push.mts の is_active = true)。
 * ★ その人の最後の 1 本 (いちばん新しい有効な宛先) は外さない (2026-10-27)。送れなくなれば 410 で外れる
 * ★ 7 日にしなかったのは、表に出たときの送り直しを入れる前の実測で、毎日使っている 4 人の唯一の宛先が
 *   7 日より古かったため (10-10 に読んでいる人の宛先が 09-27 のまま)。
 * @returns 外した数
 */
export async function deactivateStaleSubscriptions(days: number): Promise<number> {
  if (!Number.isFinite(days) || days <= 0) return 0;   // ★ 壊れた設定で全部外さない
  // ★ その人のいちばん新しい有効な宛先は外さない (2026-10-27 小野さん判断)。古い版の画面は送り直さないので、毎日使っている人
  //   (ある利用者) の唯一の宛先まで外していた (14 日で 1,483 回送り、失敗 0)。置き去りの宛先は、新しい宛先がある人の古い方
  const { rowCount } = await pool.query(
    `UPDATE push_subscriptions SET is_active = false, updated_at = now()
      WHERE is_active AND updated_at < now() - make_interval(days => $1)
        AND id NOT IN (
          SELECT DISTINCT ON (user_id) id FROM push_subscriptions
           WHERE is_active ORDER BY user_id, updated_at DESC, id
        )`,
    [Math.floor(days)],
  );
  return rowCount ?? 0;
}

/**
 * 無効になってから長い宛先を消す (2026-10-31 小野さん判断 3)。
 * ★ 無効の宛先は消さずに残していたので、10-31 に 554 本中 532 本が無効だった。
 *   無効の宛先は送らないので害は無いが、見張り (push_reach) と数えるたびに混ざる。
 * ★ 無効にした時刻は updated_at (外すときに進める)。消しても、その端末で開き直せば送り直しで新しく入る
 * @returns 消した数
 */
export async function deleteOldInactiveSubscriptions(days: number): Promise<number> {
  if (!Number.isFinite(days) || days <= 0) return 0;   // ★ 壊れた設定で全部消さない
  const { rowCount } = await pool.query(
    'DELETE FROM push_subscriptions WHERE NOT is_active AND updated_at < now() - make_interval(days => $1)',
    [Math.floor(days)],
  );
  return rowCount ?? 0;
}

let staleSweepTimer: NodeJS.Timeout | null = null;

/**
 * 起動時に 1 回 + 1 日ごとに掃除する。日数は PUSH_STALE_DAYS (既定 30)。
 * 無効になってから PUSH_INACTIVE_DELETE_DAYS (既定 90) 日たった宛先は消す
 */
export function startPushStaleSweep(): void {
  if (staleSweepTimer) return;
  const days = Number(process.env.PUSH_STALE_DAYS || 30);
  const deleteDays = Number(process.env.PUSH_INACTIVE_DELETE_DAYS || 90);
  // ★ 改善ループ 149: 0 本でも 1 行残す (1 日 1 回)。以前は外した・消したときだけ書いていて、回ったかどうかを後から言えなかった
  const run = () => {
    deactivateStaleSubscriptions(days)
      .then((n) => logger.info(`[push] ${days} 日送り直されていない宛先を ${n} 本外しました`))
      .catch((err) => logger.warn(`[push] 古い宛先の掃除に失敗: ${errorText(err)}`));
    deleteOldInactiveSubscriptions(deleteDays)
      .then((n) => logger.info(`[push] 無効になってから ${deleteDays} 日たった宛先を ${n} 本消しました`))
      .catch((err) => logger.warn(`[push] 無効の宛先の削除に失敗: ${errorText(err)}`));
  };
  run();
  staleSweepTimer = setInterval(run, 24 * 3_600_000);
  staleSweepTimer.unref();  // ★ 停止を妨げない (#368)
}

// ─── #673 RLS (docs/17 §3.4): 他人の行を読む・書く知らせは、人のいない仕事の口座で流す ───
export function sendPushToUser(...args: Parameters<typeof sendPushToUser__inner>): ReturnType<typeof sendPushToUser__inner> { return runAsSystem(() => sendPushToUser__inner(...args)); }
export function sendPushToRoomMembers(...args: Parameters<typeof sendPushToRoomMembers__inner>): ReturnType<typeof sendPushToRoomMembers__inner> { return runAsSystem(() => sendPushToRoomMembers__inner(...args)); }
