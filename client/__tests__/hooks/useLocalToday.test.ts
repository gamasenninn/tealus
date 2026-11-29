/** 改善ループ 141: 開きっぱなしで 0 時を越しても「今日」が前の日のままにならない */
import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useLocalToday } from '../../src/hooks/useLocalToday';

describe('useLocalToday', () => {
  afterEach(() => vi.useRealTimers());

  it('★ 0 時を越したら 1 分以内に新しい日付になる', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 29, 23, 59, 30));
    const { result } = renderHook(() => useLocalToday());
    expect(result.current).toBe('2026-11-29');
    act(() => { vi.setSystemTime(new Date(2026, 10, 30, 0, 0, 10)); vi.advanceTimersByTime(60 * 1000); });
    expect(result.current).toBe('2026-11-30');
  });

  it('★ 画面が戻ったとき (スマホの眠りのあと) すぐ新しくする', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 29, 22, 0));
    const { result } = renderHook(() => useLocalToday());
    act(() => { vi.setSystemTime(new Date(2026, 10, 30, 7, 0)); document.dispatchEvent(new Event('visibilitychange')); });
    expect(result.current).toBe('2026-11-30');
  });
});
