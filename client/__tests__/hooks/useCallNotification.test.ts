// 着信に応答したら、サーバーに「参加した」(call:start) を送る (#524)
// ★ 2026-10-09 UI 試験で: 応答しても送っていなかった。2 人で話していても部屋の見出しは「待機中」、
//   サーバーは発信者 1 人の通話だと思い込み、残った着信の画面からの拒否で話している最中の通話を終えうる
import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useCallNotification } from '../../src/hooks/useCallNotification';

const handlers = new Map<string, (d: unknown) => void>();
const emit = vi.fn();
vi.mock('../../src/services/socket', () => ({
  getSocket: () => ({
    emit,
    on: (name: string, fn: (d: unknown) => void) => handlers.set(name, fn),
    off: (name: string) => handlers.delete(name),
  }),
}));
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u-b' }, token: 't' }) }));
vi.mock('../../src/stores/capabilityStore', () => ({
  useCapabilityStore: { getState: () => ({ realtimeVoiceAvailable: true }) },
}));
vi.mock('../../src/stores/confirmStore', () => ({ notify: vi.fn() }));

describe('useCallNotification — 応答', () => {
  beforeEach(() => { handlers.clear(); emit.mockClear(); });

  it('★ 応答したら call:start を送って通話に加わる', () => {
    const { result } = renderHook(() => useCallNotification());
    act(() => handlers.get('call:incoming')!({ roomId: 'r1', callerId: 'u-a', callerName: 'A' }));
    expect(result.current.incomingCall?.roomId).toBe('r1');

    act(() => result.current.acceptCall());

    // ★ #535 join: 続いている通話に入るだけ (発信者が切った後なら、本体は新しい通話を始めない)
    expect(emit).toHaveBeenCalledWith('call:start', { roomId: 'r1', join: true });
    expect(result.current.activeCall?.roomId).toBe('r1');
    expect(result.current.incomingCall).toBeNull();
  });

  it('拒否では call:start を送らない (call:reject だけ)', () => {
    const { result } = renderHook(() => useCallNotification());
    act(() => handlers.get('call:incoming')!({ roomId: 'r1', callerId: 'u-a', callerName: 'A' }));
    act(() => result.current.rejectCall());
    expect(emit).toHaveBeenCalledWith('call:reject', { roomId: 'r1', callerId: 'u-a' });
    expect(emit).not.toHaveBeenCalledWith('call:start', expect.anything());
  });
});

// 2026-12-12 改善ループのフォーム 9 番 A: 本体が通話の開始を断ったとき (1 分 6 回を超えた・通話の機械が止まっている)、
// 「システム が通話を拒否しました」でなく、本体が添えた理由を出す
describe('useCallNotification — 本体が断ったときの知らせ', () => {
  beforeEach(() => { handlers.clear(); emit.mockClear(); });

  it('★ 理由 (message) があればそれを出し、通話の画面を閉じる', async () => {
    const { notify } = await import('../../src/stores/confirmStore');
    vi.mocked(notify).mockClear();
    const { result } = renderHook(() => useCallNotification());
    act(() => result.current.startCall('r1'));
    act(() => handlers.get('call:rejected')!({ roomId: 'r1', userName: 'システム', reason: 'too_many_starts', message: '通話の開始が続いています。少し待ってから掛け直してください' }));
    expect(notify).toHaveBeenCalledWith('通話の開始が続いています。少し待ってから掛け直してください');
    expect(result.current.activeCall).toBeNull();
  });

  it('理由が無ければ今までどおり「〇〇 が通話を拒否しました」', async () => {
    const { notify } = await import('../../src/stores/confirmStore');
    vi.mocked(notify).mockClear();
    const { result } = renderHook(() => useCallNotification());
    act(() => result.current.startCall('r1'));
    act(() => handlers.get('call:rejected')!({ roomId: 'r1', userName: 'B' }));
    expect(notify).toHaveBeenCalledWith('B が通話を拒否しました');
  });
});
