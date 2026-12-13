/**
 * 人ごと・部屋ごとに「最後に触った端末」の目印を 1 つ覚える (docs/07 §3.4)。
 *
 * ★ 2026-12-10 (小野さん判断 B): 自動の読み上げは部屋へ 1 回配るので、その部屋を開いていた端末が全部鳴っていた
 *   (PC で指示したあとスマホに切り替えたら PC でも鳴った。離れた場所の開きっぱなしの PC が鳴りうる)。
 *   画面は触ったときに device:active で知らせ、本体はその人の全端末へ配る。鳴らすかどうかは画面が決める。
 * ★ 2026-12-12 (改善ループのフォーム 4 番 A): 人ごとに 1 つだと、スマホで部屋 Y を開いたまま PC で部屋 X を触ると、
 *   Y の読み上げがどこでも鳴らなかった。部屋ごとに覚える (触ったとき開いていた部屋・開いた部屋)。
 *   部屋を離れた端末は device:release で手放す。★ 切れた (閉じた・電源) では手放さない (フォーム 5 番 A)。
 * ★ プロセスの中だけで覚える (DB に書かない)。再起動で忘れると「無い」= その部屋を開いている端末が今までどおり全部鳴る。
 * ★ socket.io に依存しない。
 */

const byUser = new Map<string, Map<string, string>>();

/** 画面が送る目印の形 (crypto.randomUUID など)。それ以外は捨てる */
export function isDeviceId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
}

/**
 * 1 人が覚えておく部屋の数の上限 (改善ループ 164)。
 * ★ 本体は部屋の ID の形しか見ないので、でたらめな ID を送り続けると際限なく増え、つなぐたびに全部を返していた。
 *   超えたら古く触った部屋から忘れる (忘れた部屋は「まだ誰も」= 開いている端末が今までどおり鳴る)。
 */
export const MAX_ROOMS_PER_USER = 300;

export function setActiveDevice(userId: string, roomId: string, deviceId: string): void {
  let rooms = byUser.get(userId);
  if (!rooms) { rooms = new Map(); byUser.set(userId, rooms); }
  rooms.delete(roomId);   // 触った順に並べ直す (いちばん古いものが先頭)
  rooms.set(roomId, deviceId);
  while (rooms.size > MAX_ROOMS_PER_USER) {
    const oldest = rooms.keys().next().value;
    if (oldest === undefined) break;
    rooms.delete(oldest);
  }
}

/** 目印がその端末のときだけ手放す。手放したら true */
export function releaseActiveDevice(userId: string, roomId: string, deviceId: string): boolean {
  const rooms = byUser.get(userId);
  if (!rooms || rooms.get(roomId) !== deviceId) return false;
  rooms.delete(roomId);
  if (rooms.size === 0) byUser.delete(userId);
  return true;
}

/** いま覚えている目印。まだ誰も決まっていなければ null */
export function getActiveDevice(userId: string, roomId: string): string | null {
  return byUser.get(userId)?.get(roomId) ?? null;
}

/** つないだ端末に渡す、その人の部屋ごとの目印 */
export function activeDevicesOf(userId: string): Record<string, string> {
  return Object.fromEntries(byUser.get(userId) ?? []);
}

/** テスト用 */
export function clearActiveDevices(): void {
  byUser.clear();
}
