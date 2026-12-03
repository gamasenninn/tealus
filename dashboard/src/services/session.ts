/**
 * 管理画面の鍵の決まり (製品評価 3、2026-12-03。構造レビュー 1 回目の 3)。本体の口 (api.ts)・agent-server の口 (agentApi.ts)・socket が全部ここを通る
 *
 * ★ 画面 (client/src/services/api.ts) で直した 2 つを写した:
 *   1. 使っている間に鍵を延ばす — 本体は応答に X-Refreshed-Token を付ける (docs/05 §5)。同じ人で期限が先の鍵なら差し替える
 *   2. 期限切れ (401) でログインに戻す — 以前は 401 でもログイン済みの顔のまま、どの画面も「HTTP 401」を出し続けた
 * ★ 以前は 2 つの口と socket が別々に鍵を持っていた (api は起動時に読んだ値・agentApi は毎回 localStorage・socket は接続時の値で固定)
 */
const KEY = 'dashboard_token';

export function getToken(): string | null {
  return localStorage.getItem(KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(KEY, token);
  else localStorage.removeItem(KEY);
}

/** JWT の中の id と exp だけを読む (署名は確かめない。差し替えてよいかの見比べに使うだけ。client と同じ) */
export function tokenClaims(token: string): { id: string; exp: number } | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const p = JSON.parse(json) as { id?: unknown; exp?: unknown };
    return typeof p.id === 'string' && typeof p.exp === 'number' ? { id: p.id, exp: p.exp } : null;
  } catch {
    return null;
  }
}

/** 応答の X-Refreshed-Token を見て、同じ人で期限が先なら鍵を差し替える (空・別の人・期限が前なら何もしない) */
export function takeRefreshedToken(res: { headers?: { get?: (k: string) => string | null } }): void {
  const fresh = res.headers?.get?.('X-Refreshed-Token');
  const cur = getToken();
  if (!fresh || !cur || fresh === cur) return;
  const next = tokenClaims(fresh);
  const now = tokenClaims(cur);
  if (!next || !now || next.id !== now.id || next.exp <= now.exp) return;
  setToken(fresh);
}

let onUnauthorized: (() => void) | null = null;
/** 401 のときに呼ぶ (authStore がログアウトを渡す) */
export function setOnUnauthorized(fn: (() => void) | null): void {
  onUnauthorized = fn;
}

/** 応答の status を伝える。ログイン中の 401 (ログインの打ち間違いを除く) ならログインに戻す */
export function reportStatus(status: number, path: string): void {
  if (status === 401 && getToken() && !path.startsWith('/auth/login')) onUnauthorized?.();
}
