import { getIo } from '../io-registry.mts';
import express from 'express';
import type { Request, Response } from 'express';
import type { Server } from 'socket.io';
import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { requireMember, requireMemberOrSystemAdmin, requireGroup, isRoomAdmin } from '../middleware/roomAccess.mts';
import { canInviteToRoom } from '../utils/permissions.mts';
import { fireWebhooks } from '../services/webhook.mts';
import { insertSystemMessage } from '../services/systemMessage.mts';
import { announceRoomJoined, announceRoomUpdated, announceRoomLeft } from '../services/roomJoined.mts';
import { isUuid, badIdMessage, rejectBadUuidParam } from '../utils/uuid.mts';
import { REQUESTER_HEADER } from '../services/requesterScope.mts';
import { isRoomMember } from '../services/roomMembership.mts';
import { announceMemberRemoved } from '../services/memberEvents.mts';

/**
 * ★ 窓口の口座が、自分の作った部屋に社員を後から足す (2026-11-15 小野さん承認、EC の Q0(15) の 1、docs/02 is_external_contact)。
 *   機械のアカウントは招待しない (改善ループ 13) のただ 1 つの例外。EC の店の人が後から増えると、前の「ECゲスト #N」を見られなかった。
 *   呼んだ口座に窓口の印があり、その部屋を作ったのがその口座で、AI の道具の印が付いていないときだけ真。
 * ★ 印は認証の SELECT に足さず、ここで引く (新しい列を認証で読むと、migrate 前の起動で全員のログインが落ちる)
 */
async function deskMayInvite(req: Request, roomId: string): Promise<boolean> {
  if (!req.user || req.get(REQUESTER_HEADER) !== undefined) return false;
  const r = await pool.query(
    `SELECT 1 FROM users u JOIN rooms r ON r.created_by = u.id
       JOIN room_members rm ON rm.room_id = r.id AND rm.user_id = u.id
      WHERE u.id = $1 AND u.is_external_contact AND r.id = $2`,
    [req.user.id, roomId]
  );
  // ★ いまもメンバーかはここで見る (改善ループ 57、Fable の点検)。手前の requireMemberOrSystemAdmin は、
  //   口座がシステム管理者ならメンバーでなくても通すので、そこに頼ると抜けた部屋にも足せた
  return r.rows.length > 0;
}

export const router = express.Router({ mergeParams: true });
router.param('userId', rejectBadUuidParam);   // ★ リファクタリングループ 18: 形の崩れた ID は DB に渡さず 400

const LAST_GROUP_ADMIN_ERROR = '最後のグループ管理者は外せません。先に他のメンバーをグループ管理者にしてください';

/**
 * ★ この人のほかに、有効なグループ管理者がいるか (改善ループ 39・40)。退会・解除・退会させるの 3 か所で同じ判定を使う。
 *   以前は 3 か所に別々に書かれ、退会させる道には無く、無効にした人も「ほかの管理者」に数えていた
 *   (無効にしても room_members は残るので、管理者のいない部屋が作れた)
 */
async function otherActiveGroupAdminExists(roomId: string, userId: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM room_members rm JOIN users u ON u.id = rm.user_id
      WHERE rm.room_id = $1 AND rm.role = 'admin' AND rm.user_id <> $2 AND u.is_active LIMIT 1`,
    [roomId, userId]
  );
  return r.rows.length > 0;
}

// Helper: Insert system message (#390 で services/systemMessage.mts へ移動。bot join と共有)

/**
 * POST /api/rooms/:id/members
 * Add a member to the group (any member can invite)
 */
router.post('/', authenticate, requireMemberOrSystemAdmin, requireGroup, async (req: Request, res: Response) => {
  // #282: guest は member であっても他 user を招待できない (fail-closed)。
  // client は招待ボタンを隠すが、API 直叩きもサーバーで弾く。
  const roomId = (req.params as { id: string }).id;
  // ★ 窓口の口座 (上の deskMayInvite)。この道では、足す相手も絞る (下の userResult)
  // ★ 改善ループ 57: 窓口の印があれば、機械でなくても窓口の道だけを通す。本番の ec-front はふつうの利用者の口座で、
  //   機械だけに効く作りだと「どの部屋にも誰でも足せる」ままだった (守りが一つも掛からない)
  let viaDesk = false;
  let isDesk = false;
  try {
    isDesk = (await pool.query('SELECT 1 FROM users WHERE id = $1 AND is_external_contact', [req.user!.id])).rows.length > 0;
    if (isDesk) viaDesk = await deskMayInvite(req, roomId);
  } catch (err) { logger.error('Add member desk check error:', err); return res.status(500).json({ error: E.SERVER_ERROR }); }
  if (isDesk && !viaDesk) {
    return res.status(403).json({ error: '窓口の口座が足せるのは、自分が作って今もいる部屋だけです' });
  }
  if (!isDesk && !canInviteToRoom(req.user)) {
    return res.status(403).json({ error: req.user?.is_bot ? '機械のアカウントはメンバーを招待できません' : 'ゲストユーザはメンバーを招待できません' });
  }
  const { user_id } = req.body;

  if (!user_id) {
    return res.status(400).json({ error: 'user_id は必須です' });
  }
  if (!isUuid(user_id)) return res.status(400).json({ error: badIdMessage(String(user_id)) });   // ★ #543

  try {
    // Check if already a member
    if (await isRoomMember(roomId, user_id)) {
      return res.status(409).json({ error: '既にメンバーです' });
    }

    // Check user exists
    const userResult = await pool.query<{ id: string; display_name: string; role: string; is_bot: boolean; is_external_contact: boolean }>(
      'SELECT id, display_name, role, is_bot, is_external_contact FROM users WHERE id = $1 AND is_active = true',
      [user_id]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'ユーザーが見つかりません' });
    }
    // ★ 窓口の道で足せるのは社員だけ (ゲスト・機械・窓口は不可)。作るときより狭くする (docs/02)
    const target = userResult.rows[0];
    if (viaDesk && (target.role === 'guest' || target.is_bot || target.is_external_contact)) {
      return res.status(403).json({ error: '窓口の口座が足せるのは社員だけです' });
    }

    // Add member
    const result = await pool.query(
      `INSERT INTO room_members (room_id, user_id, role)
       VALUES ($1, $2, 'member')
       RETURNING room_id, user_id, role, joined_at`,
      [roomId, user_id]
    );

    // System message
    // (routes → app は真の循環依存のため、元の lazy require の意図を動的 import で保持)
    const addedName = userResult.rows[0].display_name;
    const adderName = req.user!.display_name;
    const io = getIo();
    // ★ #486 追加された人の接続を部屋に入れ、本人に知らせる (system メッセージより先に。本人にも届くように)
    announceRoomJoined(roomId, [user_id]);
    await insertSystemMessage(roomId, `${adderName}が${addedName}を追加しました`, io, req.user!.id);

    io.to(roomId).emit('member:added', { room_id: roomId, user_id, display_name: addedName });

    // Webhook notification
    fireWebhooks('member.joined', roomId, {
      room: { id: roomId },
      member: { id: user_id, display_name: addedName },
      added_by: { id: req.user!.id, display_name: adderName },
    });

    announceRoomUpdated(roomId);   // ★ #489 開いている人の見出しの人数・役割を反映する
    res.json({ member: result.rows[0] });
  } catch (err) {
    logger.error('Add member error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * DELETE /api/rooms/:id/members/me
 * Leave the group
 */
router.delete('/me', authenticate, requireMember, requireGroup, async (req: Request, res: Response) => {
  const roomId = (req.params as { id: string }).id;
  const userId = req.user!.id;

  try {
    // ★ #536 最後の 1 人は退会できない。空になった部屋は、削除の口がメンバーにしか開いていないので誰も消せずに残った。
    //   1 人だけの部屋は、退会でなく削除で片づける
    const others = await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id != $2 LIMIT 1', [roomId, userId]);
    if (others.rows.length === 0) {
      return res.status(400).json({ error: 'メンバーがあなただけなので退会できません。部屋を削除してください。' });
    }

    // Check if last admin (ほかにメンバーがいるのに、有効なグループ管理者が自分だけなら断る)
    if (req.memberRole === 'admin') {
      if (!(await otherActiveGroupAdminExists(roomId, userId))) {
        // ★ ほかが全員無効なら、管理者にしても数えられない (改善ループ 41)。従っても通らない案内を出さない
        const activeOthers = await pool.query(
          `SELECT 1 FROM room_members rm JOIN users u ON u.id = rm.user_id
            WHERE rm.room_id = $1 AND rm.user_id <> $2 AND u.is_active LIMIT 1`,
          [roomId, userId]
        );
        return res.status(400).json({
          error: activeOthers.rows.length > 0
            ? 'あなたは最後のグループ管理者です。先に他のメンバーをグループ管理者に変更してください。'
            : 'ほかのメンバーは全員利用停止です。その人たちを退会させてから、部屋を削除してください。'
        });
      }
    }

    // Remove member
    await pool.query(
      'DELETE FROM room_members WHERE room_id = $1 AND user_id = $2',
      [roomId, userId]
    );

    // System message
    const io = getIo();
    await insertSystemMessage(roomId, `${req.user!.display_name}が退会しました`, io, req.user!.id);
    announceMemberRemoved(io, roomId, userId);   // ★ 知らせと、端末をこの部屋の配信から抜くのは対
    announceRoomLeft(roomId, userId);   // ★ #533 外れた本人の画面から部屋を消す

    // Webhook notification
    fireWebhooks('member.left', roomId, {
      room: { id: roomId },
      member: { id: userId, display_name: req.user!.display_name },
    });

    announceRoomUpdated(roomId);   // ★ #489 残った人の見出しの人数を反映する (抜けた本人は受信から外れている)
    res.json({ message: '退会しました' });
  } catch (err) {
    logger.error('Leave group error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * DELETE /api/rooms/:id/members/:userId
 * Kick a member (group: admin only / direct: 本来の 2 人が 3 人目を外す — #391)
 *
 * ★ requireGroup を外してある。#390 で join の穴は塞いだが、**出口が無かった**ため
 *   1 件を DB 直操作で外す羽目になった。「入れないが、万一入っていたら出せる」が本来の形。
 *
 * ★ direct には admin が居ない (作成時に 2 人とも role='member')。したがって group と同じ
 *   admin 判定は使えず、**joined_at が最古のメンバー = 本来の 2 人** を基準にする:
 *     - 本来の 2 人だけが操作できる (侵入した側が本人を追い出せない)
 *     - 本来の 2 人は外せない (= 2 人を下回らない)
 *   3 人全員の joined_at が同一という異常な状態では誰も外せない = 安全側に倒れる。
 */
router.delete('/:userId', authenticate, requireMemberOrSystemAdmin, async (req: Request, res: Response) => {
  const roomId = (req.params as { id: string }).id;
  const targetUserId = (req.params as { userId: string }).userId;

  // Cannot kick self
  if (targetUserId === req.user!.id) {
    return res.status(400).json({ error: E.SELF_KICK_NOT_ALLOWED });
  }

  try {
    const roomType = await pool.query<{ type: string }>('SELECT type FROM rooms WHERE id = $1', [roomId]);
    if (roomType.rows.length === 0) {
      return res.status(404).json({ error: E.ROOM_NOT_FOUND });
    }

    if (roomType.rows[0].type === 'group') {
      if (!isRoomAdmin(req)) {
        return res.status(403).json({ error: 'グループ管理者だけがメンバーを退会させられます' });
      }
    } else {
      // direct: 本来の 2 人 = joined_at が最古の行
      const original = await pool.query<{ user_id: string }>(
        `SELECT user_id FROM room_members
          WHERE room_id = $1
            AND joined_at = (SELECT MIN(joined_at) FROM room_members WHERE room_id = $1)`,
        [roomId]
      );
      const originalIds = original.rows.map((r) => r.user_id);
      if (!originalIds.includes(req.user!.id)) {
        return res.status(403).json({ error: E.DIRECT_ORIGINAL_MEMBER_REQUIRED });
      }
      if (originalIds.includes(targetUserId)) {
        return res.status(400).json({ error: E.DIRECT_ORIGINAL_MEMBER_PROTECTED });
      }
    }

    // Check target is a member
    const target = await pool.query<{ user_id: string; display_name: string; role: string }>(
      `SELECT rm.user_id, rm.role, u.display_name FROM room_members rm
       JOIN users u ON u.id = rm.user_id
       WHERE rm.room_id = $1 AND rm.user_id = $2`,
      [roomId, targetUserId]
    );
    if (target.rows.length === 0) {
      return res.status(404).json({ error: 'メンバーが見つかりません' });
    }
    // ★ 最後のグループ管理者は退会させられない (改善ループ 40。解除には守りがあるのに、この道には無かった)
    if (target.rows[0].role === 'admin' && !(await otherActiveGroupAdminExists(roomId, targetUserId))) {
      return res.status(400).json({ error: LAST_GROUP_ADMIN_ERROR });
    }

    // Remove member
    await pool.query(
      'DELETE FROM room_members WHERE room_id = $1 AND user_id = $2',
      [roomId, targetUserId]
    );

    // System message
    const targetName = target.rows[0].display_name;
    const io = getIo();
    await insertSystemMessage(roomId, `${req.user!.display_name}が${targetName}を退会させました`, io, req.user!.id);
    announceMemberRemoved(io, roomId, targetUserId);
    announceRoomLeft(roomId, targetUserId);   // ★ #533 外れた本人の画面から部屋を消す

    // Webhook notification
    fireWebhooks('member.left', roomId, {
      room: { id: roomId },
      member: { id: targetUserId, display_name: targetName },
      removed_by: { id: req.user!.id, display_name: req.user!.display_name },
    });

    announceRoomUpdated(roomId);   // ★ #489 残った人の見出しの人数を反映する
    // ★ 画面のボタン・部屋のお知らせと同じ言葉にそろえる (以前は「除外しました」)
    res.json({ message: `${targetName}を退会させました` });
  } catch (err) {
    logger.error('Kick member error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * PUT /api/rooms/:id/members/:userId/role
 * Change member role (group admin only)
 */
router.put('/:userId/role', authenticate, requireMemberOrSystemAdmin, requireGroup, async (req: Request, res: Response) => {
  const roomId = (req.params as { id: string }).id;
  const targetUserId = (req.params as { userId: string }).userId;
  const { role } = req.body;

  if (!isRoomAdmin(req)) {
    return res.status(403).json({ error: 'グループ管理者のみが権限を変更できます' });
  }

  if (!role || !['admin', 'member'].includes(role)) {
    return res.status(400).json({ error: 'role は admin または member を指定してください' });
  }

  try {
    // Check target is a member
    const target = await pool.query<{ user_id: string; role: string; display_name: string; user_role: string }>(
      `SELECT rm.user_id, rm.role, u.display_name, u.role AS user_role FROM room_members rm
       JOIN users u ON u.id = rm.user_id
       WHERE rm.room_id = $1 AND rm.user_id = $2`,
      [roomId, targetUserId]
    );
    if (target.rows.length === 0) {
      return res.status(404).json({ error: 'メンバーが見つかりません' });
    }
    // ★ お客様 (guest) の口座はグループ管理者にしない (12-06、Q0 の 9 番)。なると、部屋の名前・アプリの登録・メンバーを外す、ができた
    if (role === 'admin' && target.rows[0].user_role === 'guest') {
      return res.status(400).json({ error: 'お客様のアカウントは、グループ管理者にできません' });
    }
    // ★ 最後のグループ管理者は解除できない (改善ループ 39)。退会には同じ守りがあるのに降格には無く、
    //   管理者のいない部屋が作れた
    if (target.rows[0].role === 'admin' && role === 'member' && !(await otherActiveGroupAdminExists(roomId, targetUserId))) {
      return res.status(400).json({ error: LAST_GROUP_ADMIN_ERROR });
    }

    const result = await pool.query(
      'UPDATE room_members SET role = $1 WHERE room_id = $2 AND user_id = $3 RETURNING room_id, user_id, role, joined_at',
      [role, roomId, targetUserId]
    );

    // System message
    const targetName = target.rows[0].display_name;
    const io = getIo();
    if (role === 'admin') {
      await insertSystemMessage(roomId, `${req.user!.display_name}が${targetName}をグループ管理者にしました`, io, req.user!.id);
    } else {
      await insertSystemMessage(roomId, `${req.user!.display_name}が${targetName}のグループ管理者を解除しました`, io, req.user!.id);
    }

    announceRoomUpdated(roomId);   // ★ #489 開いている人の見出しの人数・役割を反映する
    res.json({ member: result.rows[0] });
  } catch (err) {
    logger.error('Change role error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
