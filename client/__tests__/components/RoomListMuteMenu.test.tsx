/**
 * 改善ループ 148 (11-30 承認 5): 部屋の一覧の長押し (右クリック) に「このルームの通知を切る / 戻す」
 * ★ 以前は部屋の「≡」の奥 (メンバー一覧の下) にしかなく、使っていたのは 254 の所属のうち 2 件だった
 */
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const setRoomNotification = vi.fn((_id: string, muted: boolean) => Promise.resolve({ push_muted: muted }));
vi.mock('../../src/services/socket', () => ({ getSocket: () => null }));
vi.mock('../../src/services/api', () => ({ api: { getOnlineUsers: () => Promise.resolve({ online: [] }), setRoomNotification: (id: string, m: boolean) => setRoomNotification(id, m) } }));

import RoomList from '../../src/components/room-list/RoomList';
import { useRoomStore } from '../../src/stores/roomStore';
import { useAuthStore } from '../../src/stores/authStore';
import { useMultiTalkStore } from '../../src/stores/multiTalkStore';

beforeEach(() => {
  setRoomNotification.mockClear();
  useAuthStore.setState({ user: { id: 'me', role: 'user', display_name: '私' } } as never);
  useMultiTalkStore.setState({ pendingOpen: null, openRoomIds: [], sidebarHidden: false });
});

function open(rooms: unknown[]) {
  useRoomStore.setState({ rooms, fetchRooms: vi.fn(), error: null } as never);
  const { container } = render(<MemoryRouter initialEntries={['/talk']}><RoomList /></MemoryRouter>);
  fireEvent.contextMenu(container.querySelector('.room-item')!);
}

describe('部屋の一覧の長押しの通知', () => {
  it('★ 鳴っている部屋は「通知を切る」で切れる', async () => {
    open([{ id: 'r1', type: 'group', name: '無線', member_count: 3, unread_count: 0, push_muted: false }]);
    fireEvent.click(screen.getByText(/このルームの通知を切る/));
    await waitFor(() => expect(setRoomNotification).toHaveBeenCalledWith('r1', true));
    await waitFor(() => expect(useRoomStore.getState().rooms[0].push_muted).toBe(true));
  });

  it('切っている部屋は「通知を戻す」', async () => {
    open([{ id: 'r1', type: 'group', name: '無線', member_count: 3, unread_count: 0, push_muted: true }]);
    fireEvent.click(screen.getByText(/このルームの通知を戻す/));
    await waitFor(() => expect(setRoomNotification).toHaveBeenCalledWith('r1', false));
  });
});
