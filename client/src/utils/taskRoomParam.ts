/**
 * タスク一覧を「部屋のアプリ」として開くときの、部屋の決め方 (docs/16 §5.2、2026-12-05)。
 *
 * ★ `/tasks?room=<部屋の ID>` はその部屋。`/tasks?room=here` は「このページを枠に入れている部屋」
 *   (アプリパネルは部屋の画面 `/rooms/<ID>` の中の枠なので、外側の画面の道から読む)。
 *   here にすると、どの部屋にも同じ URL を登録できる。
 * ★ 外側が別のサイトのとき (読めない)・部屋の画面でないときは、絞らない (空を返す)。見当で部屋を決めない。
 */
const ROOM_PATH = /^\/rooms\/([^/?#]+)/;

/** 外側の画面の道。枠の中でない・読めないときは空 */
export function parentPath(): string {
  try {
    return window.parent && window.parent !== window ? window.parent.location.pathname : '';
  } catch {
    return '';
  }
}

/**
 * 枠の中から「元の会話」を開くときの URL。開く先は 1 つ外側の画面 (`_parent`)。
 * ★ 改善ループ 148: いちばん外 (`_top`) で開くと、マルチトークの中ではパネルを並べた画面ごと 1 部屋の画面に置き換わった。
 *   1 つ外側なら、ふつうの部屋の画面ではその画面、マルチトークではそのパネルだけが移る。
 *   外側がマルチトークのパネル (`?embed=true`) なら、その印を引き継ぐ (パネルの形のまま開く)
 */
export function sourceUrlForParent(roomId: string, msgId: string, search: string = parentSearch()): string {
  const embed = new URLSearchParams(search).get('embed') === 'true';
  return `/rooms/${roomId}?msg=${msgId}${embed ? '&embed=true' : ''}`;
}

/** 外側の画面の ? 以降。枠の中でない・読めないときは空 */
export function parentSearch(): string {
  try {
    return window.parent && window.parent !== window ? window.parent.location.search : '';
  } catch {
    return '';
  }
}

/** 枠の中で開かれているか */
export function isFramed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/** URL の room の値から、絞る部屋の ID を決める。決められなければ空 */
export function roomFromParam(value: string | null | undefined, parent: string = parentPath()): string {
  const v = (value ?? '').trim();
  if (!v) return '';
  if (v !== 'here') return v;
  const m = ROOM_PATH.exec(parent);
  return m ? decodeURIComponent(m[1]) : '';
}
