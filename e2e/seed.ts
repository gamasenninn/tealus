/**
 * 3 人を本物の口で作る (Playwright の globalSetup。本体はもう起きている)
 * A: 最初の登録 (人が 0 人のときだけ開く口) → 管理者。B・C: A が管理画面の口で作る → 最初のパスワードを変える (作った直後は変更を求められるため)
 * ★ 2 回目以降 (手元で DB を残して流し直す) は、もういる人はそのまま使う
 */
import { A, B, C, BASE } from './accounts.ts';

async function call(method: string, p: string, body?: unknown, token?: string) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await r.json(); } catch { /* 本文なし */ }
  return { status: r.status, body: json };
}

async function login(u: { login_id: string; password: string }) {
  return call('POST', '/api/auth/login', { login_id: u.login_id, password: u.password });
}

export default async function seed() {
  let a = await login(A);
  if (a.status !== 200) {
    const reg = await call('POST', '/api/auth/register', A);
    if (reg.status !== 201 && reg.status !== 200) throw new Error(`A の登録に失敗: ${reg.status} ${JSON.stringify(reg.body)}`);
    a = await login(A);
  }
  if (a.status !== 200) throw new Error(`A がログインできない: ${a.status}`);

  for (const u of [B, C]) {
    if ((await login(u)).status === 200) continue;
    const initial = `${u.password}-first`;
    const made = await call('POST', '/api/admin/users', { login_id: u.login_id, display_name: u.display_name, password: initial }, a.body.token);
    if (made.status !== 201) throw new Error(`${u.login_id} を作れない: ${made.status} ${JSON.stringify(made.body)}`);
    const first = await login({ login_id: u.login_id, password: initial });
    const changed = await call('PUT', '/api/auth/password', { current_password: initial, new_password: u.password }, first.body.token);
    if (changed.status !== 200) throw new Error(`${u.login_id} のパスワードを変えられない: ${changed.status} ${JSON.stringify(changed.body)}`);
  }
}
