/**
 * クライアント側 permission helper (#282 Phase D)
 *
 * server/src/utils/permissions.mts と同じ role セマンティクスをクライアントでも持ち、
 * guest に対して使えない UI（room 作成 / メンバー招待 / user 検索 等）を非表示にする。
 * server 側が 403 で最終防御するので、これは「死にボタン」を見せない UX 整合のため。
 */

/** role を持ちうる object (User のほか、partial なテスト用 user も受ける) */
export type UserLike = { role?: string | null; is_bot?: boolean } | null | undefined;

export function getRole(user: UserLike): string | null {
  if (!user || typeof user !== 'object') return null;
  return user.role || null;
}

export function isAdmin(user: UserLike): boolean {
  return getRole(user) === 'admin';
}

export function isGuest(user: UserLike): boolean {
  return getRole(user) === 'guest';
}

/** room / direct 作成権限。guest は不可。 */
export function canCreateRoom(user: UserLike): boolean {
  return !isGuest(user);
}

/** ★ #575 利用者の一覧・オンラインを引けるか。サーバーの canSearchUsers と同じ (admin / user)。ゲストは引けない */
export function canSearchUsers(user: UserLike): boolean {
  const role = getRole(user);
  return role === 'admin' || role === 'user';
}

/** room へ他 user を招待する権限。guest は不可。★ 機械も不可 (サーバと揃える、改善ループ 13 回目) */
export function canInviteToRoom(user: UserLike): boolean {
  if (user?.is_bot) return false;
  return !isGuest(user);
}

/** ★ 会話モード (AI と話す) を使えるか。サーバはゲストに 403 を返す (10-23) ので、ボタンも出さない (改善ループ 14 回目) */
export function canUseVoiceChat(user: UserLike): boolean {
  const role = getRole(user);
  return role === 'admin' || role === 'user';
}

/**
 * ★ #496 部屋のタグを消せるか。サーバーの DELETE /api/rooms/:id/tags/:tagId と同じ条件
 * (タグを作った人 / 部屋の管理者 / システム管理者)。消すと付いていた投稿すべてから外れる
 * @param myRoomRole 部屋での自分の役割 (メンバー一覧の role: 'admin' / 'member')
 */
export function canDeleteRoomTag(
  tag: { created_by?: string | null } | null | undefined,
  user: { id?: string; role?: string | null } | null | undefined,
  myRoomRole: string | null | undefined,
): boolean {
  if (!user || !tag) return false;
  if (isAdmin(user)) return true;
  if (myRoomRole === 'admin') return true;
  return !!tag.created_by && tag.created_by === user.id;
}

/**
 * スタンプの組を直せるか (名前を変える・消す)。作った人かシステム管理者。
 * ★ リファクタリングループ 9 (11-30): 以前は StampPicker の中に `pack?.created_by === user?.id || 管理者` と書いてあり、
 *   組も利用者も無い (undefined === undefined) と「直せる」になった
 */
export function canEditStampPack(pack: { created_by?: string | null } | null | undefined, user: { id?: string; role?: string | null } | null | undefined): boolean {
  if (!user) return false;
  if (isAdmin(user)) return true;
  return !!pack?.created_by && pack.created_by === user.id;
}

/** ★ #495 スタンプを作る権限。guest は送るだけ (サーバーの POST /api/stamps/generate も 403) */
export function canCreateStamp(user: UserLike): boolean {
  return !isGuest(user);
}

/**
 * #485-2 部屋を画面から削除できるか。サーバーの DELETE /api/rooms/:id と同じ条件
 * (グループ・自分しかいない)。外れた人に「押すと 403 になるボタン」を見せない。
 * ★ #643 (2026-11-05 小野さん判断 4): 作った本人でなくてよい (作った人がいなくなり、1 人残った人が退会も削除もできなかった)。
 *   システム管理者は、ほかのメンバーが残っていても消せる
 */
export function canDeleteRoom(
  room: { type?: string; created_by?: string } | null | undefined,
  userId: string | undefined,
  memberIds: string[],
  isSystemAdmin = false,
): boolean {
  if (!room || !userId || room.type !== 'group') return false;
  if (isSystemAdmin) return true;
  return memberIds.length === 1 && memberIds[0] === userId;
}

/** role の日本語表示ラベル。 */
export function roleLabel(user: UserLike): string {
  if (user?.is_bot) return 'BOT';
  const role = getRole(user);
  if (role === 'admin') return '管理者';
  if (role === 'guest') return 'ゲスト';
  return '一般';
}

/**
 * 音声の文字起こしを直せるか (本体の routes/transcription.mts と同じ、docs/02)。
 * 本人は直せる。メンバーは部屋の設定がオンか、送り手が機械なら直せる。★ ゲストは他の人の音声を直せない (L・2026-10-27)
 * ★ 吹き出しのボタンとメニューが別々に書いていたのを 1 つにした (2026-10-27。片方だけゲストを見ていなかった)
 */
export function canEditTranscription(p: { isOwn: boolean; isGuest: boolean; allowMemberEdit: boolean; senderIsBot: boolean }): boolean {
  return p.isOwn || (!p.isGuest && (p.allowMemberEdit || p.senderIsBot));
}

/**
 * メッセージを直せるか (メニューの「メッセージを編集 / テキストを追加」と、音声つき添付の前後送り)。改善ループ 116 で 2 か所の写しを 1 つにした。
 * ★ 本体 (server/src/services/messageEditDecide.mts) と同じ規則。別の規則を書くと、メニューは出るのに保存で 403 になる。
 *   違うのは知らない policy だけ (本体は通す・画面は出さない)。
 * 本文の無い自分の便への最初の説明文は、部屋の設定によらず直せる。
 */
export function canEditMessage(p: { isDeleted?: boolean; type?: string; hasContent: boolean; isOwn: boolean; policy: string | undefined }): boolean {
  if (p.isDeleted || p.type === 'system' || p.type === 'stamp') return false;
  const isFirstCaption = !p.hasContent && p.isOwn;
  return isFirstCaption || (p.policy === 'sender' && p.isOwn) || p.policy === 'member';
}
