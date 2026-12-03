/**
 * 部屋の一覧の同期と新着の音 (構造改善 6-3、2026-12-03。構造的なレビュー 1 回目の 11)
 *
 * ★ 以前は一覧の部品 (RoomList) の中にあり、「部品が載っていること」に頼っていた。
 *   #487・#502・#505 と音が 2 回・4 回鳴った件は全部ここから (部品が 2 つ・パネルの数だけ動いた)。
 *   今は useRoomListLiveSync にし、外枠 (DesktopShell) が 1 回だけ呼ぶ。載る条件は前と同じ (パネルの中では呼ばない)
 * ★ 開く → 新着 → 離れる の順で、鳴る・取り直す・聞くのをやめる を確かめる
 */
import { render, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = new Map<string, (d: unknown) => void>();
const fakeSocket = {
  on: (n: string, fn: (d: unknown) => void) => { handlers.set(n, fn); },
  off: (n: string) => { handlers.delete(n); },
  emit: vi.fn(),
  connected: true,
};
const joinRoom = vi.fn();
const leaveRoom = vi.fn();
vi.mock('../../src/services/socket', () => ({
  getSocket: () => fakeSocket,
  joinRoom: (id: string) => joinRoom(id),
  leaveRoom: (id: string) => leaveRoom(id),
  isSocketDisconnectedAfterConnect: () => false,
}));

import { useRoomListLiveSync } from '../../src/hooks/useRoomListLiveSync';
import { useRoomStore } from '../../src/stores/roomStore';
import { useAuthStore } from '../../src/stores/authStore';

const play = vi.fn(() => Promise.resolve());
class FakeAudio { src: string; constructor(src: string) { this.src = src; } play = play; }
vi.stubGlobal('Audio', FakeAudio);

const fetchRooms = vi.fn();
beforeEach(() => {
  handlers.clear(); fetchRooms.mockClear(); play.mockClear(); joinRoom.mockClear(); leaveRoom.mockClear();
  useAuthStore.setState({ user: { id: 'me', role: 'user', display_name: '私', notification_sound: true } } as never);
  useRoomStore.setState({ rooms: [{ id: 'r1', type: 'group', name: '営業', member_count: 3, unread_count: 2 }], fetchRooms, error: null } as never);
});

function Host({ enabled = true }: { enabled?: boolean }) { useRoomListLiveSync(enabled); return null; }

describe('useRoomListLiveSync — 開く → 新着 → 離れる', () => {
  it('★ 開くと全部の部屋に入り、ほかの人の新着で 1 回鳴る', () => {
    render(<Host />);
    expect(joinRoom).toHaveBeenCalledWith('r1');
    act(() => handlers.get('message:new')!({ id: 'm1', room_id: 'r1', sender_id: 'other', type: 'text' }));
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('自分の投稿では鳴らない', () => {
    render(<Host />);
    act(() => handlers.get('message:new')!({ id: 'm2', room_id: 'r1', sender_id: 'me', type: 'text' }));
    expect(play).not.toHaveBeenCalled();
  });

  it.each([['unread:changed'], ['message:updated'], ['message:deleted']])('★★ %s で一覧を取り直す (#532)', async (event) => {
    render(<Host />);
    const before = fetchRooms.mock.calls.length;
    act(() => handlers.get(event)!({ room_id: 'r1' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });   // 同じ知らせは全タブに届くので少し待つ (2026-11-01)
    expect(fetchRooms.mock.calls.length).toBe(before + 1);
  });

  it('★ 離れたら聞くのをやめ、部屋から抜ける', () => {
    const { unmount } = render(<Host />);
    unmount();
    for (const e of ['message:new', 'unread:changed', 'message:updated', 'message:deleted', 'connect']) expect(handlers.has(e)).toBe(false);
    expect(leaveRoom).toHaveBeenCalledWith('r1');
  });

  it('★ 使わない (enabled=false、マルチトークのパネルの中) なら何も聞かない (音が重ならない、#502)', () => {
    render(<Host enabled={false} />);
    expect(handlers.size).toBe(0);
    expect(joinRoom).not.toHaveBeenCalled();
  });

  it('★ 一覧の部品 (RoomList) は socket を聞かない (同期は外枠の 1 か所だけ)', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../../src/components/room-list/RoomList.tsx'), 'utf8');
    expect(src).not.toMatch(/socket\.on\(/);
    const shell = fs.readFileSync(path.join(import.meta.dirname, '../../src/components/layout/DesktopShell.tsx'), 'utf8');
    expect(shell).toMatch(/useRoomListLiveSync\(/);
  });
});
