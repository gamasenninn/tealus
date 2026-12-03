/**
 * 本体の口 (api.ts) と agent-server の口 (agentApi.ts) が、鍵の決まり (session.ts) を通ること (製品評価 3、2026-12-03)
 * ★ 2 つの口が別々に鍵を読んでいたので、片方だけ直ると「片方は延びる・片方は期限切れ」になる。両方を同じ手で確かめる
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { api } from '../src/services/api';
import { agentApi } from '../src/services/agentApi';
import { getToken, setToken, setOnUnauthorized } from '../src/services/session';

const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (id: string, exp: number) => `${b64({ alg: 'HS256' })}.${b64({ id, exp })}.sig`;

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

describe.each([
  ['本体の口 (api)', () => api.getUsers()],
  ['agent-server の口 (agentApi)', () => agentApi.getSettings()],
])('%s', (_name, call) => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    setOnUnauthorized(null);
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('いまの鍵を Authorization に載せる (後から差し替えた鍵も)', async () => {
    setToken(jwt('u1', 100));
    fetchMock.mockImplementation(async () => reply(200, { users: [], settings: {} }));   // 応答の中身は 1 回しか読めないので毎回作る
    await call();
    setToken(jwt('u1', 200));
    await call();
    const auth = fetchMock.mock.calls.map((c) => (c[1] as RequestInit).headers as Record<string, string>).map((h) => h.Authorization);
    expect(auth).toEqual([`Bearer ${jwt('u1', 100)}`, `Bearer ${jwt('u1', 200)}`]);
  });

  it('★ 応答の X-Refreshed-Token で鍵を延ばす', async () => {
    setToken(jwt('u1', 100));
    fetchMock.mockResolvedValue(reply(200, { users: [], settings: {} }, { 'X-Refreshed-Token': jwt('u1', 200) }));
    await call();
    expect(getToken()).toBe(jwt('u1', 200));
  });

  it('★ 401 でログインに戻す知らせを出し、エラーにする', async () => {
    const onUnauth = vi.fn();
    setOnUnauthorized(onUnauth);
    setToken(jwt('u1', 100));
    fetchMock.mockResolvedValue(reply(401, { error: 'トークンが無効です' }));
    await expect(call()).rejects.toThrow('トークンが無効です');
    expect(onUnauth).toHaveBeenCalledTimes(1);
  });
});
