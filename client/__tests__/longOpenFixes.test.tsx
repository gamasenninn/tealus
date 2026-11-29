/**
 * 改善ループ 141: 開きっぱなしの画面・通話まわり
 * ★ 通話の URL の鍵は、通話を始めたときの今の鍵 (store の鍵は読み込み時のままで、数日開いた画面では期限切れ)
 * ★ 通話の窓を開けなかったら、通話中のまま残さない (残すと音の掴みも残り、自動の読み上げが鳴らない)
 */
import { render, renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../src/services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: (n: string, f: unknown) => handlers.set(n, f), off: vi.fn() }),
}));
vi.mock('../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u' }, token: 'old-token' }) }));
vi.mock('../src/stores/capabilityStore', () => ({ useCapabilityStore: { getState: () => ({ realtimeVoiceAvailable: true }) } }));
const notify = vi.hoisted(() => vi.fn());
vi.mock('../src/stores/confirmStore', () => ({ notify }));

import { useCallNotification } from '../src/hooks/useCallNotification';
import CallWindow from '../src/components/call/CallWindow';
import { api } from '../src/services/api';

describe('開きっぱなしの画面の通話 (改善ループ 141)', () => {
  it('★★ 通話の URL には、始めたときの今の鍵を使う (読み込み時の古い鍵ではない)', () => {
    api.token = 'fresh-token';
    const { result } = renderHook(() => useCallNotification());
    act(() => result.current.startCall('r1'));
    expect(result.current.getCallUrl()).toContain('token=fresh-token');
    api.token = 'refreshed-again';
    expect(result.current.getCallUrl()).toContain('token=fresh-token');   // 通話中は変えない (窓を開き直さない)
  });

  it('★ 改善ループ 142: 通話の窓を開けなかったら知らせる。通話は終えず (相手まで切らない)、音も掴まない', async () => {
    const { isAudioHeld } = await import('../src/utils/audioExclusive');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const onEnd = vi.fn();
    render(<CallWindow callUrl="/rtc/?room=r1" onEnd={onEnd} />);
    expect(onEnd).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalled();
    expect(isAudioHeld()).toBe(false);
    open.mockRestore();
  });

  it('★ 通話の窓が開けたら音を掴み、閉じたら離す', async () => {
    const { isAudioHeld } = await import('../src/utils/audioExclusive');
    const open = vi.spyOn(window, 'open').mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    const { unmount } = render(<CallWindow callUrl="/rtc/?room=r1" onEnd={vi.fn()} />);
    expect(isAudioHeld()).toBe(true);
    unmount();
    expect(isAudioHeld()).toBe(false);
    open.mockRestore();
  });
});
