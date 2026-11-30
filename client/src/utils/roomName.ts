/**
 * 部屋の名前の出し方 (リファクタリングループ 7、11-30)。
 *
 * ★ 9 か所に写しがあり、決まりが 2 通り (「name → 相手の名前」と「種類で分ける」) に分かれていた。
 *   食い違うのは、名前の空のグループ (SharePage は undefined を返し、検索で落ちた) と、名前の付いた 1 対 1 の部屋。
 * ★ 決まり: グループは部屋の名前。1 対 1 は相手の名前 (無ければ部屋の名前)。種類が分からなければ名前 → 相手。
 * ★ 名前の無い 1 対 1 の呼び方 (fallback) は画面ごとに違う語のまま ('DM'・'トーク'・'ダイレクトメッセージ'・'1 対 1')。
 *   揃えるかは見た目の判断なので、ここでは引数で受ける
 */
export interface RoomNameSource {
  type?: string | null;
  name?: string | null;
  partner_display_name?: string | null;
}

export function roomDisplayName(room: RoomNameSource, fallback = 'DM'): string {
  if (room.type === 'group') return room.name || fallback;
  if (room.type === 'direct') return room.partner_display_name || room.name || fallback;
  return room.name || room.partner_display_name || fallback;
}

/**
 * 名前で絞る。前後の空白は無視し、大文字小文字を区別しない。空なら全部。
 * fallback は画面に出している呼び方 (出している語で探せるように。既定は呼び方では探さない)
 */
export function filterRoomsByName<T extends RoomNameSource>(rooms: T[], query: string, fallback = ''): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return rooms;
  return rooms.filter((r) => roomDisplayName(r, fallback).toLowerCase().includes(q));
}
