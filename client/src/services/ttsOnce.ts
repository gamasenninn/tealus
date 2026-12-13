/**
 * 自動の読み上げを、同じ端末では 1 回だけ鳴らす (2026-12-12 改善ループのフォーム 6 番 A。docs/07 §3.4)。
 *
 * ★ 同じ端末で同じ部屋を 2 つのタブ (やマルチトークのパネル) で開いていると、どれも「いまの端末」(activeDevice) なので
 *   全部が鳴り、同じ読み上げが 2 回聞こえた (12-10 より前から)。
 * ★ 鍵 (合成音声なら URL、文の読み上げなら部屋と文) を localStorage に少しの間だけ覚え、先に覚えた 1 つだけが鳴らす。
 *   タブどうしが同時に確かめても 1 つだけが通るよう、使えるなら navigator.locks で順番にする。
 * ★ 読めない・書けない (localStorage が使えない) ときは鳴らす = 今までどおり。
 */

const KEY = 'tealusTtsRecent';
const LOCK = 'tealus-tts-once';
/** 同じ鍵を「同じ読み上げ」とみなす間 */
export const TTS_ONCE_TTL_MS = 15_000;

function checkAndMark(key: string): boolean {
  const now = Date.now();
  let recent: Record<string, number> = {};
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object') recent = parsed as Record<string, number>;
  } catch { recent = {}; }
  for (const [k, t] of Object.entries(recent)) {
    if (typeof t !== 'number' || now - t > TTS_ONCE_TTL_MS) delete recent[k];
  }
  if (recent[key] !== undefined) return false;
  recent[key] = now;
  try { localStorage.setItem(KEY, JSON.stringify(recent)); } catch { /* 覚えられなくても鳴らす */ }
  return true;
}

/** 鳴らせるタブを先にするため、鳴らしにくいタブが取りに行くのを遅らせる間 */
export const TTS_DEFER_MS = 400;

/**
 * ★ 改善ループ 164: 読み込んでから一度も触っていないタブはブラウザが自動の再生を断るので、そのタブが先に取ると
 *   どのタブでも鳴らなかった。触っていない・見えていないタブは少し遅れて取りに行く (触っているタブが先に取る)。
 *   どれも鳴らしにくいときは遅れても 1 つは取るので、今までどおり鳴る。
 */
function shouldDefer(): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return true;
  const ua = typeof navigator !== 'undefined' ? (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation : undefined;
  return ua?.hasBeenActive === false;
}

/** この鍵の読み上げを、この端末で鳴らしてよいか (最初の 1 回だけ true) */
export async function claimTtsOnce(key: string): Promise<boolean> {
  if (shouldDefer()) await new Promise((r) => setTimeout(r, TTS_DEFER_MS));
  const locks = (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined);
  if (locks && typeof locks.request === 'function') {
    try {
      return await locks.request(LOCK, async () => checkAndMark(key));
    } catch { /* 下へ */ }
  }
  return checkAndMark(key);
}
