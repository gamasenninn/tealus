/**
 * 部屋の一覧の緑丸 (1 対 1 の相手がオンラインか) — リファクタリングループ 21 (12-01)
 *
 * ★ 一覧は useOnlineStatus と同じことを自前で書いていて、「つなぎ直したら取り直す」(改善ループ 36) だけが抜けていた。
 *   切れている間に相手が帰ると、一覧の緑丸だけが残った (部屋の画面は消えていた)
 */
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = new Map<string, Set<(d?: unknown) => void>>();
const fire = (n: string, d?: unknown) => { for (const fn of handlers.get(n) ?? []) fn(d); };
const fakeSocket = {
  on: (n: string, fn: (d?: unknown) => void) => { if (!handlers.has(n)) handlers.set(n, new Set()); handlers.get(n)!.add(fn); },
  off: (n: string, fn: (d?: unknown) => void) => { handlers.get(n)?.delete(fn); },
  emit: vi.fn(),
  connected: true,
};
vi.mock('../../src/services/socket', () => ({
  getSocket: () => fakeSocket,
  joinRoom: vi.fn(),
  leaveRoom: vi.fn(),
  isSocketDisconnectedAfterConnect: () => false,
}));
const getOnlineUsers = vi.fn();
vi.mock('../../src/services/api', () => ({ api: { getOnlineUsers: () => getOnlineUsers() } }));

import RoomList from '../../src/components/room-list/RoomList';
import { useRoomStore } from '../../src/stores/roomStore';
import { useAuthStore } from '../../src/stores/authStore';

beforeEach(() => {
  handlers.clear();
  getOnlineUsers.mockReset();
  useAuthStore.setState({ user: { id: 'me', role: 'user', display_name: '私' } } as never);
  useRoomStore.setState({ rooms: [{ id: 'r1', type: 'direct', name: null, partner_id: 'u2', partner_name: '相手', member_count: 2, unread_count: 0 }], fetchRooms: vi.fn(), error: null } as never);
});

const renderList = () => render(<MemoryRouter><RoomList /></MemoryRouter>);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('RoomList — オンラインの緑丸', () => {
  it('★ 一度切れてからつながったら取り直す (切れている間に帰った相手の緑丸を消す)', async () => {
    getOnlineUsers.mockResolvedValueOnce({ online: ['u2'] });
    const { container } = renderList();
    await flush();
    expect(container.querySelector('.online-dot')).not.toBeNull();

    getOnlineUsers.mockResolvedValueOnce({ online: [] });
    act(() => { fire('disconnect'); fire('connect'); });
    await flush();
    expect(getOnlineUsers).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.online-dot')).toBeNull();
  });

  it('来た知らせ (user:online / user:offline) で付け外しする', async () => {
    getOnlineUsers.mockResolvedValueOnce({ online: [] });
    const { container } = renderList();
    await flush();
    act(() => fire('user:online', { user_id: 'u2' }));
    expect(container.querySelector('.online-dot')).not.toBeNull();
    act(() => fire('user:offline', { user_id: 'u2' }));
    expect(container.querySelector('.online-dot')).toBeNull();
  });
});
