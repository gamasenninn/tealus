/**
 * 自動の読み上げは、その部屋について最後に触った端末 1 台だけで鳴らす (docs/07 §3.4)。
 *
 * ★ 2026-12-10 (小野さん判断 B): それまでは部屋を開いていた端末が全部鳴っていた。PC でポータルに指示を出したあと
 *   スマホに切り替えたら PC でも鳴った (小野さん「離れたところで指示したら、たまたま開いていた場所で鳴る。ぞっとした」)。
 * ★ 2026-12-12 (改善ループのフォーム 4 番 A): 人ごとに 1 つだと、スマホで部屋 Y を開いたまま PC で部屋 X を触ると
 *   Y の読み上げがどこでも鳴らなかった。部屋ごとに見る:
 *   - 触った = この窓 (マルチトークのパネルならそのパネル) で開いている部屋を触った
 *   - 部屋を開いた = その部屋を触った (開くのは人の操作)
 *   - 部屋を離れた = 自分がその部屋の「いまの端末」なら手放す (= まだ誰も = その部屋を開いている端末が鳴る)
 *   - ★ 窓を閉じた・切れたでは手放さない (フォーム 5 番 A。ほかの端末は触るまで鳴らない)
 * ★ 触った = タップ・クリック・キー・ホイール。マウスが通っただけ (pointermove) は数えない (机の PC のマウスに触れただけで移らないように)。
 * ★ 自分が「いまの端末」でないときだけ本体へ知らせる。本体はその人の全端末へ配る (server/src/socket/activeDevice.mts)。
 * ★ その部屋でまだ誰も決まっていない (本体の再起動直後など) ときは鳴らす = 今までどおり。
 * ★ 目印は localStorage に置くので、同じ端末のタブ・マルチトークのパネルは同じ端末として扱う。
 */

const KEY = 'tealusDeviceId';
const INPUT_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'wheel'] as const;

type Emit = (deviceId: string, roomId: string) => void;

const active = new Map<string, string>();
let openRoom: string | null = null;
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

/** 本体から届いた、ある部屋の「いまの端末」(null = 手放された) */
export function setActiveDevice(roomId: string, deviceId: string | null): void {
  if (typeof deviceId === 'string' && deviceId) active.set(roomId, deviceId);
  else active.delete(roomId);
}

/**
 * 本体から届いた 1 部屋分の知らせを当てる。
 * ★ 改善ループ 163: 目印は端末ごと (localStorage) なので、同じ端末で同じ部屋を 2 つのタブ (や外の窓とパネル) で
 *   開いていて片方が離れると、もう片方が開いたままなのに手放され、ほかの端末まで鳴る側に戻っていた。
 *   手放されたのが**この端末の目印**で、この窓がまだその部屋を開いていて見えているなら、取り直す。
 */
export function applyActiveDevice(roomId: string, deviceId: string | null, emit: Emit): void {
  const wasMine = active.get(roomId) === getDeviceId();
  setActiveDevice(roomId, deviceId);
  if (deviceId) return;
  const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  if (wasMine && openRoom === roomId && visible) claim(roomId, emit);
}

/** つないだときに本体が渡す、部屋ごとの目印の一覧で置き換える */
export function setActiveDevices(rooms: Record<string, unknown> | null | undefined): void {
  active.clear();
  for (const [roomId, deviceId] of Object.entries(rooms ?? {})) {
    if (typeof deviceId === 'string' && deviceId) active.set(roomId, deviceId);
  }
}

/** この端末で、この部屋の自動の読み上げを鳴らしてよいか */
export function shouldReadAloudHere(roomId: string): boolean {
  const who = active.get(roomId);
  return who === undefined || who === getDeviceId();
}

function claim(roomId: string, emit: Emit): void {
  const me = getDeviceId();
  if (active.get(roomId) === me) return;
  active.set(roomId, me);   // 本体の返事を待たずに自分を「いま」にする
  emit(me, roomId);
}

/** この窓で部屋を開いた (= その部屋を触った) */
export function noteRoomOpened(roomId: string, emit: Emit): void {
  openRoom = roomId;
  claim(roomId, emit);
}

/** この窓で部屋を離れた。自分がいまの端末なら手放す */
export function noteRoomLeft(roomId: string, release: Emit): void {
  if (openRoom === roomId) openRoom = null;
  const me = getDeviceId();
  if (active.get(roomId) !== me) return;
  active.delete(roomId);
  release(me, roomId);
}

/** 触ったら、この窓で開いている部屋について知らせる。戻り値で止める */
export function startActiveDeviceReporting(emit: Emit): () => void {
  const onInput = () => { if (openRoom) claim(openRoom, emit); };
  for (const ev of INPUT_EVENTS) document.addEventListener(ev, onInput, { capture: true, passive: true });
  return () => {
    for (const ev of INPUT_EVENTS) document.removeEventListener(ev, onInput, { capture: true });
  };
}

/** テスト用 */
export function resetActiveDeviceForTest(): void {
  active.clear();
  openRoom = null;
  cachedId = null;
}
