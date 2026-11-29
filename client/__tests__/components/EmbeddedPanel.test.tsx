/**
 * 改善ループ 139: マルチトークのパネル (同じ Tealus の iframe) の中でだけ壊れていたもの
 * ★ 着信の画面がパネルの数だけ出て、残りを「拒否」で消すと相手の通話が切れた
 * ★ パネルの中で「ファイル」「検索」・本文の Tealus のリンクを開くと embed=true が外れ、部屋の一覧が動き出して新着の音が 2 回鳴った
 * ★ 「新しいバージョンがあります」が全パネルに出て、押すとそのパネルだけ新しくなった
 * パネルかどうかは URL ではなく「親も同じ Tealus の画面か」(utils/embedded) で見る。URL はパネルの中で移ると落ちるため
 */
import { render, screen, renderHook } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const embed = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/utils/embedded', () => ({ isEmbeddedInSameApp: () => embed.on }));
vi.mock('../../src/components/room-list/RoomList', () => ({ default: () => <div data-testid="room-list" /> }));
const handlers = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../src/services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: (n: string, f: unknown) => handlers.set(n, f), off: (n: string) => handlers.delete(n) }),
}));
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u' }, token: 't' }) }));
vi.mock('../../src/stores/capabilityStore', () => ({ useCapabilityStore: { getState: () => ({ realtimeVoiceAvailable: true }) } }));
vi.mock('../../src/hooks/useVersionCheck', () => ({ useVersionCheck: () => ({ updateAvailable: true }) }));

import DesktopShell from '../../src/components/layout/DesktopShell';
import UpdateBanner from '../../src/components/common/UpdateBanner';
import { useCallNotification } from '../../src/hooks/useCallNotification';

const shellAt = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route element={<DesktopShell />}>
        <Route path="/search" element={<div>search</div>} />
        <Route path="/rooms/:roomId/gallery" element={<div>gallery</div>} />
      </Route>
    </Routes>
  </MemoryRouter>,
);

describe('マルチトークのパネルの中 (改善ループ 139)', () => {
  beforeEach(() => { embed.on = true; handlers.clear(); });

  it('★★ パネルの中で検索・ファイルの画面へ移っても (embed=true が無くても)、部屋の一覧を動かさない', () => {
    shellAt('/search?room_id=r1');
    expect(screen.queryByTestId('room-list')).toBeNull();
    expect(screen.getByText('search')).toBeTruthy();
  });

  it('パネルでない画面では今どおり一覧を動かす', () => {
    embed.on = false;
    shellAt('/rooms/r1/gallery');
    expect(screen.getByTestId('room-list')).toBeTruthy();
  });

  it('★★ パネルの中では着信を聞かない (着信の画面は外側の 1 つだけ)', () => {
    renderHook(() => useCallNotification());
    expect(handlers.has('call:incoming')).toBe(false);
    embed.on = false;
    renderHook(() => useCallNotification());
    expect(handlers.has('call:incoming')).toBe(true);
  });

  it('★ パネルの中には「新しいバージョンがあります」を出さない (外側を読み直せばパネルも新しくなる)', () => {
    const { container } = render(<UpdateBanner />);
    expect(container.querySelector('.update-banner')).toBeNull();
    embed.on = false;
    render(<UpdateBanner />);
    expect(screen.getByText('新しいバージョンがあります')).toBeTruthy();
  });
});
