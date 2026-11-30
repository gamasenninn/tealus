/**
 * 改善ループ 144: 画面の点灯は、鳴っている途中に部屋の投稿一覧が動いても離さない。
 * ★ 以前は点灯の持ち主が effect の中の変数で、依存が [messages]。新着・「既読 N」の更新 (143 からは AI の班の既読も) で
 *   effect が作り直されるたびに後片付けで離し、次の voice:started まで戻らなかった
 * ★ 取りに行っている間に「離す」が来たら、取れたあとで離す (以前は空振りして点いたまま残った)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useVoiceContinuousPlay } from '../../src/hooks/useVoiceContinuousPlay';
import type { Message } from '../../src/types';
import { holdAudio, releaseAudio } from '../../src/utils/audioExclusive';

let releases = 0;
let pending: Array<() => void> = [];
function sentinel() {
  const s = { release: vi.fn(async () => { releases += 1; }), addEventListener: vi.fn() };
  return s as unknown as WakeLockSentinel;
}
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

describe('useVoiceContinuousPlay の点灯 (改善ループ 144)', () => {
  beforeEach(() => {
    releases = 0; pending = [];
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: vi.fn(() => Promise.resolve(sentinel())) } });
  });
  afterEach(() => { delete (navigator as unknown as Record<string, unknown>).wakeLock; });

  it('★★ 鳴っている途中に投稿一覧が変わっても点灯を離さない', async () => {
    const m1 = [{ id: 'a', type: 'voice' }] as unknown as Message[];
    const { rerender } = renderHook(({ m }) => useVoiceContinuousPlay(m), { initialProps: { m: m1 } });
    window.dispatchEvent(new CustomEvent('voice:started'));
    await flush();
    rerender({ m: [...m1] });   // 「既読 N」の更新などで配列が作り直された
    await flush();
    expect(releases).toBe(0);
    window.dispatchEvent(new CustomEvent('voice:stop-continuous'));
    await flush();
    expect(releases).toBe(1);
  });

  it('★ 取りに行っている間に離すと言われたら、取れたあとで離す', async () => {
    let resolve!: (s: WakeLockSentinel) => void;
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: vi.fn(() => new Promise<WakeLockSentinel>((r) => { resolve = r; })) } });
    renderHook(() => useVoiceContinuousPlay([]));
    window.dispatchEvent(new CustomEvent('voice:started'));
    window.dispatchEvent(new CustomEvent('voice:stop-continuous'));
    resolve(sentinel());
    await flush();
    expect(releases).toBe(1);
  });

  it('部屋を離れたら (外したら) 離す', async () => {
    const { unmount } = renderHook(() => useVoiceContinuousPlay([]));
    window.dispatchEvent(new CustomEvent('voice:started'));
    await flush();
    unmount();
    await flush();
    expect(releases).toBe(1);
  });

  it('★ 改善ループ 145: 部屋が変わったら前の部屋の点灯を離す (パソコンの 2 列の画面は作り直されない)', async () => {
    const { rerender } = renderHook(({ r }) => useVoiceContinuousPlay([], r), { initialProps: { r: 'A' } });
    window.dispatchEvent(new CustomEvent('voice:started'));
    await flush();
    rerender({ r: 'B' });
    await flush();
    expect(releases).toBe(1);
  });

  it('★ 改善ループ 146: 部屋を移っても、通話などが掴んでいれば新しい部屋で点灯を取り直す', async () => {
    const req = (navigator as unknown as { wakeLock: { request: ReturnType<typeof vi.fn> } }).wakeLock.request;
    holdAudio('call');
    try {
      const { rerender } = renderHook(({ r }) => useVoiceContinuousPlay([], r), { initialProps: { r: 'A' } });
      await flush();
      const before = req.mock.calls.length;
      rerender({ r: 'B' });
      await flush();
      expect(req.mock.calls.length).toBe(before + 1);
    } finally { releaseAudio('call'); }
  });

  it('★ 改善ループ 147: 連続再生の最後でも、通話などが掴んでいれば離さない', async () => {
    holdAudio('call');
    try {
      renderHook(() => useVoiceContinuousPlay([{ id: 'a', type: 'voice' }] as unknown as Message[], 'A'));
      window.dispatchEvent(new CustomEvent('voice:started'));
      await flush();
      window.dispatchEvent(new CustomEvent('voice:ended', { detail: { messageId: 'a' } }));
      await flush();
      expect(releases).toBe(0);
    } finally { releaseAudio('call'); }
  });
});
