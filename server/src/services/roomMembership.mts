import { pool } from '../db/pool.mts';
import { isUuid } from '../utils/uuid.mts';

/** 問い合わせができるもの (pool か、取引の中の client) */
type Queryable = { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> };

/**
 * 操作を受ける前に、その部屋のメンバーかを確かめる (2026-09-30)。socket と REST の両方で使う。
 * ★ 部屋の ID だけで動く操作 (通話・既読・ボット API など) の入口で使う。形の崩れた ID は DB に聞かずに false
 * ★ 「メンバーか」の yes/no はここ 1 つで聞く (2026-12-02 構造的なレビュー 1 回目の 2。写しが 11 か所あった)。
 *   roomMembershipOneCheck.test.mts が写しを見張る
 * @param db 取引の中で聞くときはその client を渡す (既定は pool)
 */
export async function isRoomMember(roomId: unknown, userId: string, db: Queryable = pool): Promise<boolean> {
  if (!isUuid(roomId)) return false;
  const r = await db.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, userId]);
  return r.rows.length > 0;
}
