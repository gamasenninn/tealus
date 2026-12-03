/**
 * socket の鍵は、つなぐたびにいまの鍵を読む (製品評価 3、2026-12-03。構造レビュー 1 回目の 3)
 * ★ 以前は connectSocket(token) の鍵を固定で持ち、延ばした後のつなぎ直しでも古い鍵を出し続けた (期限が切れると断られたまま)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ioMock = vi.fn();
vi.mock('socket.io-client', () => ({
  io: (url: string, opts: unknown) => {
    ioMock(url, opts);
    return { on: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), active: true, connected: false };
  },
}));

import { connectSocket, disconnectSocket } from '../src/services/socket';
import { setToken } from '../src/services/session';

describe('socket の鍵', () => {
  beforeEach(() => { localStorage.clear(); ioMock.mockReset(); disconnectSocket(); });

  it('★ auth は関数で、呼ばれたときの鍵を渡す (つなぎ直しで新しい鍵を使う)', () => {
    setToken('old');
    connectSocket();
    const opts = ioMock.mock.calls[0][1] as { auth: (cb: (a: { token: string | null }) => void) => void };
    expect(typeof opts.auth).toBe('function');
    setToken('new');
    const got: Array<string | null> = [];
    opts.auth((a) => got.push(a.token));
    expect(got).toEqual(['new']);
  });
});
