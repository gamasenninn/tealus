/**
 * 人ごとに「最後に触った端末」の目印を 1 つ覚える (2026-12-10、小野さん判断 B。docs/07 §3.4)。
 *
 * ★ 自動の読み上げは部屋へ 1 回配るので、その部屋を開いていた端末が全部鳴っていた
 *   (PC で指示したあとスマホに切り替えたら PC でも鳴った。離れた場所の開きっぱなしの PC が鳴りうる)。
 *   画面は触ったときに device:active で知らせ、本体はその人の全端末へ配る。鳴らすかどうかは画面が決める。
 * ★ プロセスの中だけで覚える (DB に書かない)。再起動で忘れると null = 全部の端末が今までどおり鳴る。
 * ★ socket.io に依存しない。
 */

const byUser = new Map<string, string>();

/** 画面が送る目印の形 (crypto.randomUUID など)。それ以外は捨てる */
export function isDeviceId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
}

export function setActiveDevice(userId: string, deviceId: string): void {
  byUser.set(userId, deviceId);
}

/** いま覚えている目印。まだ誰も決まっていなければ null */
export function getActiveDevice(userId: string): string | null {
  return byUser.get(userId) ?? null;
}

/** テスト用 */
export function clearActiveDevices(): void {
  byUser.clear();
}
