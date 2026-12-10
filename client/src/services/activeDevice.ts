/**
 * 自動の読み上げは、その人が最後に触った端末 1 台だけで鳴らす (2026-12-10、小野さん判断 B。docs/07 §3.4)。
 *
 * ★ それまでは部屋を開いていた端末が全部鳴っていた。PC でポータルに指示を出したあとスマホに切り替えたら PC でも鳴った
 *   (小野さん「離れたところで指示したら、たまたま開いていた場所で鳴る。ぞっとした」)。
 * ★ 触った = タップ・クリック・キー・ホイール。マウスが通っただけ (pointermove) は数えない (机の PC のマウスに触れただけで移らないように)。
 * ★ 自分が「いまの端末」でないときだけ本体へ知らせる。本体はその人の全端末へ配る (server/src/socket/activeDevice.mts)。
 * ★ まだ誰も決まっていない (null。本体の再起動直後など) ときは鳴らす = 今までどおり。
 * ★ 目印は localStorage に置くので、同じ端末のタブ・マルチトークのパネルは同じ端末として扱う。
 */

const KEY = 'tealusDeviceId';
const INPUT_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'wheel'] as const;

let active: string | null = null;
let cachedId: string | null = null;

function newId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* 下へ */ }
  return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** この端末の目印 (1 度作ったら同じもの) */
export function getDeviceId(): string {
  if (cachedId) return cachedId;
  let id: string | null = null;
  try { id = localStorage.getItem(KEY); } catch { /* 使えない環境 */ }
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    id = newId();
    try { localStorage.setItem(KEY, id); } catch { /* 覚えられなくても、この画面の間は同じものを使う */ }
  }
  cachedId = id;
  return id;
}

/** 本体から届いた「いまの端末」(null = まだ誰も決まっていない) */
export function setActiveDevice(deviceId: string | null): void {
  active = typeof deviceId === 'string' && deviceId ? deviceId : null;
}

/** この端末で自動の読み上げを鳴らしてよいか */
export function shouldReadAloudHere(): boolean {
  return active === null || active === getDeviceId();
}

/** 触ったら知らせる。戻り値で止める */
export function startActiveDeviceReporting(emit: (deviceId: string) => void): () => void {
  const onInput = () => {
    const me = getDeviceId();
    if (active === me) return;
    active = me;   // 本体の返事を待たずに自分を「いま」にする
    emit(me);
  };
  for (const ev of INPUT_EVENTS) document.addEventListener(ev, onInput, { capture: true, passive: true });
  return () => {
    for (const ev of INPUT_EVENTS) document.removeEventListener(ev, onInput, { capture: true });
  };
}

/** テスト用 */
export function resetActiveDeviceForTest(): void {
  active = null;
  cachedId = null;
}
