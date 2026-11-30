/**
 * 入力欄の「出して N 秒後に消す」知らせ (リファクタリングループ 22、12-01)
 *
 * ★ MessageInput は 5 か所で setState + setTimeout を書いていて、前のタイマーを消していなかった。
 *   先に出たエラー (8 秒) のタイマーが、あとから出た別のエラーを早く消した。画面を離れてもタイマーが残った
 */
import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTransientMessage } from '../../src/hooks/useTransientMessage';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('useTransientMessage', () => {
  it('出した文を、決めた時間のあとに消す', () => {
    const { result } = renderHook(() => useTransientMessage());
    act(() => result.current[1]('送れませんでした', 5000));
    expect(result.current[0]).toBe('送れませんでした');
    act(() => { vi.advanceTimersByTime(4999); });
    expect(result.current[0]).toBe('送れませんでした');
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current[0]).toBe('');
  });

  it('★ 前の知らせのタイマーが、あとから出た知らせを早く消さない', () => {
    const { result } = renderHook(() => useTransientMessage());
    act(() => result.current[1]('マイクが使えません', 8000));
    act(() => { vi.advanceTimersByTime(6000); });
    act(() => result.current[1]('サイズが上限を超えています', 5000));
    act(() => { vi.advanceTimersByTime(2100); });   // 前のタイマー (8 秒) の時刻を過ぎた
    expect(result.current[0]).toBe('サイズが上限を超えています');
    act(() => { vi.advanceTimersByTime(2900); });
    expect(result.current[0]).toBe('');
  });

  it('空の文はすぐ消し、待っているタイマーも止める', () => {
    const { result } = renderHook(() => useTransientMessage());
    act(() => result.current[1]('x', 5000));
    act(() => result.current[1](''));
    expect(result.current[0]).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('★ 画面を離れたらタイマーを残さない', () => {
    const { result, unmount } = renderHook(() => useTransientMessage());
    act(() => result.current[1]('x', 8000));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    // 離れたあとに終わった送信の失敗などで呼ばれても、新しいタイマーは立てない
    act(() => result.current[1]('あとから届いた失敗', 8000));
    expect(vi.getTimerCount()).toBe(0);
  });
});
