/**
 * docs/19 §4.3 モニターの socket は auth.monitor = true を渡し、room:join を送らない
 */
import { describe, it, expect, vi } from 'vitest';

const emit = vi.fn();
const handlers: Record<string, (...a: unknown[]) => void> = {};
let authFn: ((cb: (a: unknown) => void) => void) | undefined;
vi.mock('socket.io-client', () => ({
  io: (_url: string, opts: { auth: (cb: (a: unknown) => void) => void }) => {
    authFn = opts.auth;
    return { on: (ev: string, fn: (...a: unknown[]) => void) => { handlers[ev] = fn; }, emit, connect: vi.fn(), disconnect: vi.fn(), active: true, connected: false };
  },
}));

import { connectMonitorSocket, monitorSocketAuth } from '../src/services/monitorSocket';
import { api } from '../src/services/api';

describe('モニターの socket', () => {
  it('★ 認証に monitor: true と今の鍵を渡す (本体が出してよい部屋だけに入れる)', () => {
    api.token = 'TOKEN-1';
    connectMonitorSocket();
    let got: unknown;
    authFn!((a) => { got = a; });
    expect(got).toMatchObject({ token: 'TOKEN-1', monitor: true });
    expect(monitorSocketAuth(null)).toMatchObject({ monitor: true });
  });
  it('★ 自分から部屋に入る送り (room:join) も書く送りもしない', () => {
    connectMonitorSocket();
    handlers.connect?.();
    expect(emit).not.toHaveBeenCalled();
  });
});
