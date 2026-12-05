/** 送っている間は 2 回目を受けない (改善ループ 151) */
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useBusy } from '../../src/hooks/useBusy';

describe('useBusy', () => {
  it('★ 走っている間に呼ばれた 2 回目は、何もしない (同じものを 2 つ作らない)', async () => {
    const { result } = renderHook(() => useBusy());
    let release: (v: string) => void = () => {};
    const fn = vi.fn(() => new Promise<string>((r) => { release = r; }));
    let first: Promise<string | undefined> = Promise.resolve(undefined);
    let second: Promise<string | undefined> = Promise.resolve(undefined);
    act(() => {
      first = result.current[1](fn);
      second = result.current[1](fn);   // 同じ描き直しの中の 2 回目
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(result.current[0]).toBe(true);
    await act(async () => { release('ok'); await first; });
    expect(await first).toBe('ok');
    expect(await second).toBeUndefined();
    expect(result.current[0]).toBe(false);
  });

  it('★ 失敗しても、次は押せる。失敗は呼ぶ側へ返す', async () => {
    const { result } = renderHook(() => useBusy());
    await act(async () => { await expect(result.current[1](async () => { throw new Error('だめ'); })).rejects.toThrow('だめ'); });
    expect(result.current[0]).toBe(false);
    const fn = vi.fn(async () => 1);
    await act(async () => { await result.current[1](fn); });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
