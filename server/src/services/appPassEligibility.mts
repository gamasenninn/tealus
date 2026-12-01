/**
 * アプリの通行証・ログインの札を出してよい人か (docs/11 §5.2・§5.4・§5.5)。出さないなら理由 (記録用)、出してよいなら null。
 *
 * ★ #672 (2026-12-01 小野さん判断): 社外の窓口の口座 (users.is_external_contact) にも出さない。
 *   それまではゲストと機械だけを外していた。通行証はアプリの前のベーシック認証を飛ばす札なので、社外の人には渡さない
 * ★ 3 つの口 (部屋のアプリ・ホームのタブ・ブラウザからのログイン) がゲストと機械の確かめを写しで持っていたので 1 つにした
 */
import { pool } from '../db/pool.mts';
import { isGuest } from '../utils/permissions.mts';
import type { AuthUser } from '../types.mts';

export async function appPassRefusal(user: AuthUser): Promise<string | null> {
  if (isGuest(user)) return 'ゲスト';
  // ★ 機械のアカウントは多くの部屋のメンバーなので、メンバーであることを人の印にしない
  if (user.is_bot) return '機械のアカウント';
  const r = await pool.query<{ is_external_contact: boolean }>('SELECT is_external_contact FROM users WHERE id = $1', [user.id]);
  if (r.rows[0]?.is_external_contact) return '社外の窓口の口座';
  return null;
}
