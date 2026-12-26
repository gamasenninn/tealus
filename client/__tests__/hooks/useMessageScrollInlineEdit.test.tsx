/**
 * #700 吹き出しの中で直している間は、自動で一番下へ飛ばさない (docs/tealus_voice_ui_wireframe.md §7.1 約束 4)。
 * 止めるのは下へ合わせることだけ: 新着・中身の変化・画像の読み込み。既読と 300 件への切り詰めは止めない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

let messages: { id: string; sender_id: string }[] = [];
const trimToLatest = vi.fn();
vi.mock('../../src/stores/messageStore', () => ({
  useMessageStore: () => ({ messages, loadMore: vi.fn(), hasMore: false, trimToLatest }),
}));
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u1' } }) }));
vi.mock('../../src/stores/roomStore', () => {
  const useRoomStore = () => ({});
  (useRoomStore as unknown as { getState: () => unknown }).getState = () => ({ fetchRooms: vi.fn() });
  return { useRoomStore };
});
vi.mock('../../src/services/attention', () => ({ isAttending: () => true, onAttentionChange: () => () => {} }));
vi.mock('../../src/services/api', () => ({ api: { markRead: vi.fn().mockResolvedValue(undefined), editTranscription: vi.fn() } }));
vi.mock('../../src/services/socket', () => ({ getSocket: () => ({ emit: vi.fn(), connected: true }) }));

import { useMessageScroll } from '../../src/hooks/useMessageScroll';
import { useInlineEditStore } from '../../src/stores/inlineEditStore';
import { api } from '../../src/services/api';

describe('useMessageScroll — 吹き出しの中で直している間 (#700)', () => {
  let height = 1000;
  beforeEach(() => {
    vi.useFakeTimers();
    useInlineEditStore.setState({ drafts: {} });
    trimToLatest.mockClear();
    vi.mocked(api.markRead).mockClear();
    messages = [{ id: 'm0', sender_id: 'other' }];
    height = 1000;
  });
  afterEach(() => vi.useRealTimers());

  const openRoom = () => {
    const hook = renderHook(() => useMessageScroll('room1'));
    const c = document.createElement('div');
    Object.defineProperty(c, 'scrollHeight', { configurable: true, get: () => height });
    hook.result.current.messagesContainerRef.current = c;
    act(() => { vi.runAllTimers(); });
    return { ...hook, c };
  };
  const editing = () => useInlineEditStore.setState({ drafts: { room1: { id: 'm0', text: 'x', base: 'x', saving: false, error: null, changedElsewhere: false } } });

  it('直していなければ、新着で一番下へ合わせる (今までどおり)', () => {
    const { rerender, c } = openRoom();
    c.scrollTop = 0; height = 1500;
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(c.scrollTop).toBe(1500);
  });

  it('★ 直している間は、新着で下へ合わせない。既読と切り詰めは止めない', () => {
    const { rerender, c } = openRoom();
    editing();
    c.scrollTop = 0; height = 1500;
    trimToLatest.mockClear();
    vi.mocked(api.markRead).mockClear();
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(c.scrollTop).toBe(0);
    expect(trimToLatest).toHaveBeenCalled();
    expect(api.markRead).toHaveBeenCalled();
  });

  it('★ 直している間は、画像の読み込みで下へ合わせない', () => {
    const { c, result } = openRoom();
    // 見張りはスクロールか中身の変化で付く (一番下にいる状態で)
    c.scrollTop = 1000;
    act(() => { result.current.handleScroll(); });
    editing();
    c.scrollTop = 0; height = 1500;
    act(() => { c.dispatchEvent(new Event('load')); });
    expect(c.scrollTop).toBe(0);
    useInlineEditStore.setState({ drafts: {} });
    act(() => { c.dispatchEvent(new Event('load')); });
    expect(c.scrollTop).toBe(1500);
  });

  it('★ 自分で送ったとき (scroll:bottom の instant) は直していても下へ', () => {
    const { c } = openRoom();
    editing();
    c.scrollTop = 0; height = 1500;
    act(() => { window.dispatchEvent(new CustomEvent('scroll:bottom', { detail: { instant: true } })); });
    expect(c.scrollTop).toBe(1500);
  });
});
