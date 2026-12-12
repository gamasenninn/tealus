/**
 * フォームの問いが指す「どの投稿の何秒目か」(12-12 小野さんの相談、実験)。
 *
 * Q0 (文字起こしの直しの確認) の問いは「sum_88422 [1:49] 正能さん → 西濃さん」のように、
 * 作った班の内部の番号で書かれていて、Tealus の画面からその投稿へたどれなかった。
 * 問いに `source: { message_id, at }` を書けば、フォームから**いまの編集画面**を開ける。
 *
 * ★ フォームの中にエディターを埋め込まない。直す場所を 1 か所 (いまの編集画面) に保つため —
 *   2 か所で直せると、エディターで直した語をフォームの「戻して」が班の手で巻き戻すことがある。
 * ★ 読めない source は捨てるだけで、フォームそのものは壊さない (古い・別の形のフォームは今のまま)。
 * ★ 同じ部屋の投稿だけ (トーク画面の読み込みを使うため)。
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FormSource {
  messageId: string;
  /** 秒。無い・読めないときは null (場所だけ) */
  at: number | null;
}

/** 秒 (数) か "m:ss" / "h:mm:ss" を秒にする。読めなければ null */
function parseAt(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
}

/** 問い (フォームの field) の source を読む。無い・ID の形でないときは null */
export function formSourceOf(field: { source?: unknown }): FormSource | null {
  const s = field.source;
  if (!s || typeof s !== 'object') return null;
  const { message_id, at } = s as { message_id?: unknown; at?: unknown };
  if (typeof message_id !== 'string' || !UUID_RE.test(message_id)) return null;
  return { messageId: message_id, at: parseAt(at) };
}

/** 秒を m:ss / h:mm:ss で書く */
export function formatAt(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** 合図の名前。受けるのはその投稿の吹き出し (MessageBubble / VoiceBubble) */
export const FORM_OPEN_SOURCE = 'form:open-source';

/** その投稿の編集画面を、その秒から開いてと頼む */
export function requestOpenSource(src: FormSource): void {
  window.dispatchEvent(new CustomEvent(FORM_OPEN_SOURCE, { detail: { messageId: src.messageId, at: src.at } }));
}

/** 自分宛の「開いて」を受ける (秒を渡す)。@returns 購読解除関数 */
export function onOpenSource(messageId: string, handler: (at: number | null) => void): () => void {
  const listener = (e: Event) => {
    const d = (e as CustomEvent<{ messageId?: string; at?: number | null }>).detail;
    if (d?.messageId !== messageId) return;
    handler(typeof d.at === 'number' ? d.at : null);
  };
  window.addEventListener(FORM_OPEN_SOURCE, listener);
  return () => window.removeEventListener(FORM_OPEN_SOURCE, listener);
}
