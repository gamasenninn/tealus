/**
 * モニター画面に出してよい部屋の決まり (docs/19 §4.1・§4.2、#693、2026-12-17)。★ どの口もここだけを使う。
 *
 * 出してよい部屋 = その人が room_members にいる かつ 1 対 1 (type = 'direct') でない かつ hide_from_monitor でない。
 * ★ 管理者も同じ決まり (RLS では管理者は全部読めるので、RLS に任せず SQL に書く。RLS はその下の守りとして残る)
 */
import { pool } from '../pool.mts';

/** 出してよい部屋の ID を返す副問い合わせ。userParam は SQL のプレースホルダ ($1 など) */
export function monitorRoomIdsSql(userParam: string): string {
  return `SELECT r.id FROM rooms r
          JOIN room_members rm ON rm.room_id = r.id AND rm.user_id = ${userParam}
          WHERE r.type <> 'direct' AND r.hide_from_monitor = false`;
}

export interface MonitorRoom { id: string; name: string | null; type: string }

/** 出してよい部屋の一覧 (名前の順) */
export async function listMonitorRooms(userId: string): Promise<MonitorRoom[]> {
  const { rows } = await pool.query<MonitorRoom>(
    `SELECT r.id, r.name, r.type FROM rooms r
      WHERE r.id IN (${monitorRoomIdsSql('$1')})
      ORDER BY r.name NULLS LAST, r.id`,
    [userId]);
  return rows;
}

/** その部屋を、その人のモニターに出してよいか */
export async function isMonitorRoom(userId: string, roomId: string): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM (${monitorRoomIdsSql('$1')}) s WHERE s.id = $2`, [userId, roomId]);
  return rows.length > 0;
}

/** その部屋を、モニターに出してよい人 (メンバーのうち。部屋が 1 対 1 か出さないなら空) */
export async function monitorViewersOfRoom(roomId: string): Promise<string[]> {
  const { rows } = await pool.query<{ user_id: string }>(
    `SELECT rm.user_id FROM room_members rm JOIN rooms r ON r.id = rm.room_id
      WHERE rm.room_id = $1 AND r.type <> 'direct' AND r.hide_from_monitor = false`,
    [roomId]);
  return rows.map((r) => r.user_id);
}
