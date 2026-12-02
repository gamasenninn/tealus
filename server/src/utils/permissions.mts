/**
 * Permission helpers — users.role / room.role に基づく capability check
 *
 * Tealus 根幹原則 (AI と人間の区別は最小限、interaction primitive は同じ) を維持しつつ、
 * users.role の 3 class (admin / user / guest) に対応した capability check を一元化する。
 *
 * 関連: #282 Phase B (ゲストユーザ role 拡張)、#124 pivot
 *
 * 使い方:
 *   const { isAdmin, isGuest, canCreateRoom } = require('../utils/permissions.mts');
 *   if (!isAdmin(req.user)) { return res.status(403)... }
 *   if (!canCreateRoom(req.user)) { return res.status(403)... }
 */

export const ROLES = Object.freeze({
  ADMIN: 'admin',
  USER: 'user',
  GUEST: 'guest',
});

/** role を持ちうる object (AuthUser のほか、テストの partial user も受ける) */
export type UserLike = { role?: string | null; is_bot?: boolean | null } | null | undefined;

/**
 * Get user's role with null-safe access
 */
export function getRole(user: UserLike): string | null {
  if (!user || typeof user !== 'object') return null;
  return user.role || null;
}

// ===== Role-class checks =====

/**
 * Returns true if user.role === 'admin'
 */
export function isAdmin(user: UserLike): boolean {
  return getRole(user) === ROLES.ADMIN;
}

/**
 * Returns true if user.role === 'user' (一般 user、admin / guest ではない)
 */
export function isUser(user: UserLike): boolean {
  return getRole(user) === ROLES.USER;
}

/**
 * Returns true if user.role === 'guest'
 */
export function isGuest(user: UserLike): boolean {
  return getRole(user) === ROLES.GUEST;
}

// ===== 社内の人かの段 (構造的なレビュー 2-2、2026-12-02 小野さん A。どの口がどの段かは docs/02「社内の人かの段」の表) =====
// ★ 段は 4 つ。名前を付けて、口が勝手に書き方を作らないようにする (以前は 4 通りの書き方が口ごとに散っていた)
//   1. isStaff        役割が管理者か一般 (ゲスト・役割なしは外す)。機械も役割で見る
//   2. !isGuest       ゲストでない (役割なしも通る)。古い口がこの形。新しい口は 1 を使う
//   3. isStaffHuman   1 のうち機械でない (人の操作: 招待など)
//   4. 社外の窓口も外す  services/appPassEligibility.mts の appPassRefusal (印が req.user に無いので DB を引く。今はアプリの通行証だけ)

/** 1. 社内の人 (役割が管理者か一般) */
export function isStaff(user: UserLike): boolean {
  return isAdmin(user) || isUser(user);
}

/** 3. 社内の人で、機械でない */
export function isStaffHuman(user: UserLike): boolean {
  return !user?.is_bot && isStaff(user);
}

// ===== Ability checks (Phase B: minimum subset、Phase C で拡張) =====

/**
 * 新規 room 作成権限。admin / user は OK、guest は不可。
 */
export function canCreateRoom(user: UserLike): boolean {
  return isStaff(user);
}

/**
 * room へ他 user を招待する権限。
 * admin: any room、user: 自分が member の room (= 呼び出し側で member 判定して渡す)、guest: 不可。
 *
 * 本 helper は role-class レベルの判定のみ、room membership は呼び出し側で行う。
 */
export function canInviteToRoom(user: UserLike): boolean {
  return isStaffHuman(user);   // ★ 改善ループ 13 回目: 機械は人の操作 (招待) をしない
}

/**
 * 他 user の情報を検索 / 一覧する権限。
 * admin: any、user: 同 organization 内、guest: 自分自身のみ。
 *
 * 本 helper は role-class レベル、specific filter は呼び出し側で実装する。
 */
export function canSearchUsers(user: UserLike): boolean {
  return isStaff(user);
}

/**
 * 音声の文字起こしを直せる (やり直せる) か (改善ループ 68、#649 B-2)。直す・やり直すの 2 つの口で使う。
 * ★ 画面の client/src/utils/permissions.ts と同じ形・同じ規則 (テストで中身を突き合わせている)。
 * - 本人は直せる / ゲストは他の人の音声を直せない (部屋の設定がオンでも・機械の音声でも、2026-10-27)
 * - それ以外は、部屋の設定でメンバーの編集が許されているか、送り手が機械 (2026-10-24) のとき
 */
export function canEditTranscription(p: { isOwn: boolean; isGuest: boolean; allowMemberEdit: boolean; senderIsBot: boolean }): boolean {
  return p.isOwn || (!p.isGuest && (p.allowMemberEdit || p.senderIsBot));
}
