/**
 * #474 部屋を開いたままの端末が、画面が裏にある間も届いた投稿を既読にしていた
 *
 * useMessageScroll は「新しい投稿が増えたとき、いちばん下付近にいれば読み込んだ分をまとめて既読にする」。
 * ここも画面が見えているかを見ていなかった。裏にある間の分は useSocketSync が溜めて、戻ったときに既読にする。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

let messages: { id: string; sender_id: string }[] = [];
vi.mock('../../src/stores/messageStore', () => ({
  useMessageStore: () => ({ messages, loadMore: vi.fn(), hasMore: false, trimToLatest: vi.fn() }),
}));
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u1' } }) }));
const fetchRooms = vi.fn();
vi.mock('../../src/stores/roomStore', () => {
  const useRoomStore = () => ({});
  (useRoomStore as unknown as { getState: () => unknown }).getState = () => ({ fetchRooms });
  return { useRoomStore };
});
// ★ 2026-11-23 既読と「見ている」は「人が使っているか」(services/attention.ts) で決める。ここでは画面の表裏と
//   att.using (窓が選ばれていて 3 分以内に触った、の代わり) で置き換える。attention 自身の判定は attention.test.ts
const att = vi.hoisted(() => ({ using: true, cbs: new Set<(a: boolean) => void>() }));
vi.mock('../../src/services/attention', () => {
  const isAttending = () => document.visibilityState === 'visible' && att.using;
  return {
    isAttending,
    onAttentionChange: (cb: (a: boolean) => void) => {
      const onVis = () => cb(isAttending());
      document.addEventListener('visibilitychange', onVis);
      att.cbs.add(cb);
      return () => { document.removeEventListener('visibilitychange', onVis); att.cbs.delete(cb); };
    },
  };
});
const setUsing = (v: boolean) => { att.using = v; for (const cb of [...att.cbs]) cb(document.visibilityState === 'visible' && v); };
vi.mock('../../src/services/api', () => ({ api: { markRead: vi.fn() } }));
const emit = vi.fn();
let connected = true;
vi.mock('../../src/services/socket', () => ({ getSocket: () => ({ emit, connected }) }));

import { useMessageScroll } from '../../src/hooks/useMessageScroll';
import { api } from '../../src/services/api';

describe('useMessageScroll — 画面が見えているときだけ、まとめて既読にする (#474)', () => {
  let visibility: DocumentVisibilityState = 'visible';

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    visibility = 'visible';
    vi.mocked(api.markRead).mockReset().mockResolvedValue(undefined as never);
    emit.mockReset();
    fetchRooms.mockReset();
    connected = true;
    messages = [{ id: 'm0', sender_id: 'other' }];
  });
  afterEach(() => vi.useRealTimers());

  // 部屋を開いて初回の既読まで進めた状態を作る (いちばん下にいる)
  const openRoom = () => {
    const hook = renderHook(() => useMessageScroll('room1'));
    hook.result.current.messagesEndRef.current = { scrollIntoView: vi.fn() } as unknown as HTMLDivElement;
    hook.result.current.messagesContainerRef.current = document.createElement('div');   // jsdom の高さは 0 = いちばん下
    act(() => { vi.runAllTimers(); });
    vi.mocked(api.markRead).mockClear();
    emit.mockClear();
    return hook;
  };

  // ★ 改善ループ 37: 既読のあと、この画面は自分で一覧を取り直し、さらに同じタブに届く unread:changed でも取り直していた (2 本)
  it('★ 既読にしたあと、つながっていれば自分では一覧を取り直さない (unread:changed が届く)', async () => {
    const { rerender } = openRoom();
    fetchRooms.mockClear();
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(api.markRead).toHaveBeenCalled();
    expect(fetchRooms).not.toHaveBeenCalled();
  });

  it('★ 切れているときは、既読のあと自分で一覧を取り直す (知らせが届かないので)', async () => {
    const { rerender } = openRoom();
    fetchRooms.mockClear();
    connected = false;
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(fetchRooms).toHaveBeenCalled();
  });

  // ★ 改善ループ 142 (承認 6): 送るのは一番新しい他の人の投稿 1 件だけ。既読は部屋ごとの位置 1 つなので、それで足りる。
  //   読み込んだ全部を送ると、本体が全部を数えて部屋じゅうへ配っていた (配る範囲は本体が位置から決める)
  it('見えている間は、投稿が増えたら既読にする (送るのは一番新しい 1 件だけ)', () => {
    const { rerender } = openRoom();
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(api.markRead).toHaveBeenCalledWith('room1', ['m1']);
  });

  it('★ 一番新しいのが自分の投稿なら、その前の他の人の投稿を送る', () => {
    const { rerender } = openRoom();
    messages = [...messages, { id: 'm1', sender_id: 'other' }, { id: 'mine', sender_id: 'u1' }];
    rerender();
    expect(api.markRead).toHaveBeenCalledWith('room1', ['m1']);
  });

  it('★ 自分の投稿しか無ければ送らない', () => {
    messages = [{ id: 'mine0', sender_id: 'u1' }];
    const { rerender } = openRoom();
    messages = [...messages, { id: 'mine1', sender_id: 'u1' }];
    rerender();
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it('★ 上へ古い便を読み足しても、古い ID は送らない', () => {
    messages = [{ id: 'm5', sender_id: 'other' }];
    const { rerender } = openRoom();
    // 古い便が前に入る (loadMore)。そのあと新着が来ても、送るのは一番新しい 1 件だけ
    messages = [{ id: 'm1', sender_id: 'other' }, { id: 'm2', sender_id: 'other' }, ...messages];
    rerender();
    messages = [...messages, { id: 'm6', sender_id: 'other' }];
    rerender();
    for (const call of vi.mocked(api.markRead).mock.calls) {
      expect(call[1]).not.toContain('m1');
      expect(call[1]).not.toContain('m2');
    }
    expect(api.markRead).toHaveBeenLastCalledWith('room1', ['m6']);
  });

  // ★ #474 の残り: 裏のタブが自分で読み込み直したとき (新しい版への更新など) も、開いた部屋をまとめて既読にしていた。
  //   確認中に裏のタブを読み込み直したら 13 件が既読になった
  it('★★ 裏で部屋を開いた (読み込み直した) ときは既読にせず、見えるようになったら既読にする', () => {
    visibility = 'hidden';
    const hook = renderHook(() => useMessageScroll('room1'));
    hook.result.current.messagesEndRef.current = { scrollIntoView: vi.fn() } as unknown as HTMLDivElement;
    hook.result.current.messagesContainerRef.current = document.createElement('div');
    act(() => { vi.runAllTimers(); });
    expect(api.markRead).not.toHaveBeenCalled();

    visibility = 'visible';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(api.markRead).toHaveBeenCalledWith('room1', ['m0']);
  });

  it('★ 見えるようになる前に部屋を離れたら、既読にしない', () => {
    visibility = 'hidden';
    const hook = renderHook(() => useMessageScroll('room1'));
    hook.result.current.messagesEndRef.current = { scrollIntoView: vi.fn() } as unknown as HTMLDivElement;
    hook.result.current.messagesContainerRef.current = document.createElement('div');
    act(() => { vi.runAllTimers(); });
    hook.unmount();
    visibility = 'visible';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it('★★ 裏にある間に投稿が増えても、既読にしない', () => {
    const { rerender } = openRoom();
    visibility = 'hidden';
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(api.markRead).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

/**
 * #506 最下部まで見ている部屋で、長い新着や裏のタブだと画面が下まで追いかけなかった (監視中に新着が埋もれる)
 * ★ 本番で実測: 前に出ていて短い投稿 (71px) は追いかけるが、長い投稿 (218px) は 222px 取り残される。
 *   裏のタブでは短い投稿でも取り残される (滑らかなスクロールが裏では動かない)
 * ★ 直し方: 「最下部にいるか」はスクロールのたびに記録し、新着が来る前の状態で判定する。
 *   最下部にいたら一度に一番下へ合わせる。画像の読み込みなどで背が伸びても合わせ直す
 */
describe('useMessageScroll — 画面に出ていても、人が使っていなければ既読にしない (2026-11-23)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    att.using = true;
    vi.mocked(api.markRead).mockReset().mockResolvedValue(undefined as never);
    connected = true;
    messages = [{ id: 'm0', sender_id: 'other' }];
  });
  afterEach(() => { vi.useRealTimers(); att.using = true; });

  const mount = () => {
    const hook = renderHook(() => useMessageScroll('room1'));
    hook.result.current.messagesEndRef.current = { scrollIntoView: vi.fn() } as unknown as HTMLDivElement;
    hook.result.current.messagesContainerRef.current = document.createElement('div');
    return hook;
  };

  it('★★ 使っていない状態で部屋を開いても既読にせず、使い始めたら既読にする', () => {
    att.using = false;
    mount();
    act(() => { vi.runAllTimers(); });
    expect(api.markRead).not.toHaveBeenCalled();
    act(() => setUsing(true));
    expect(api.markRead).toHaveBeenCalledWith('room1', ['m0']);
  });

  it('★★ 使っていない間に投稿が増えても既読にしない', () => {
    const hook = mount();
    act(() => { vi.runAllTimers(); });
    vi.mocked(api.markRead).mockClear();
    act(() => setUsing(false));
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    hook.rerender();
    act(() => { vi.runAllTimers(); });
    expect(api.markRead).not.toHaveBeenCalled();
  });

  // ★ 改善ループ 99: 使っていない間に「表に戻った・つなぎ直した」の取り直し (catchUp) で入った便は、
  //   socket の新着と違って useSocketSync が溜めないので、使い始めても既読にならず未読が残っていた
  it('★★ 使っていない間に増えた便は、使い始めたら既読にする (取り直しで入った便も)', () => {
    const hook = mount();
    act(() => { vi.runAllTimers(); });
    vi.mocked(api.markRead).mockClear();
    act(() => setUsing(false));
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    hook.rerender();
    act(() => { vi.runAllTimers(); });
    expect(api.markRead).not.toHaveBeenCalled();
    act(() => setUsing(true));
    expect(api.markRead).toHaveBeenCalledWith('room1', ['m1']);   // ★ 改善ループ 142: 一番新しい 1 件だけ
  });
});

describe('useMessageScroll — 最下部にいたら新着を追いかける (#506)', () => {
  let visibility: DocumentVisibilityState = 'visible';

  /** 高さとスクロール位置を持たせた入れ物 (jsdom には高さの計算がない) */
  function makeContainer(clientHeight: number, scrollHeight: number) {
    const el = document.createElement('div');
    const box = { clientHeight, scrollHeight, scrollTop: Math.max(0, scrollHeight - clientHeight) };
    Object.defineProperty(el, 'clientHeight', { get: () => box.clientHeight });
    Object.defineProperty(el, 'scrollHeight', { get: () => box.scrollHeight });
    Object.defineProperty(el, 'scrollTop', { get: () => box.scrollTop, set: (v: number) => { box.scrollTop = Math.min(v, box.scrollHeight - box.clientHeight); } });
    return { el, box, gap: () => box.scrollHeight - box.scrollTop - box.clientHeight };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    visibility = 'visible';
    vi.mocked(api.markRead).mockReset().mockResolvedValue(undefined as never);
    messages = [{ id: 'm0', sender_id: 'other' }];
  });
  afterEach(() => vi.useRealTimers());

  function openAtBottom() {
    const c = makeContainer(700, 2000);
    const hook = renderHook(() => useMessageScroll('room1'));
    hook.result.current.messagesEndRef.current = { scrollIntoView: vi.fn() } as unknown as HTMLDivElement;
    hook.result.current.messagesContainerRef.current = c.el;
    act(() => { vi.runAllTimers(); });
    act(() => { hook.result.current.handleScroll(); });   // 最下部にいる
    return { ...hook, c };
  }

  it('★★★ 長い新着 (100px を超える) でも、最下部にいたら一番下まで合わせる', () => {
    const { rerender, c } = openAtBottom();
    c.box.scrollHeight += 218;                               // 描いたあと = 下端が伸びている
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(c.gap()).toBe(0);
  });

  it('★★ 裏のタブでも合わせる (滑らかなスクロールに頼らない)', () => {
    const { rerender, c } = openAtBottom();
    visibility = 'hidden';
    c.box.scrollHeight += 71;
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(c.gap()).toBe(0);
  });

  it('★★ 上にさかのぼって読んでいるときは動かさない', () => {
    const { result, rerender, c } = openAtBottom();
    c.box.scrollTop = 500;                                   // 上へ
    act(() => { result.current.handleScroll(); });
    c.box.scrollHeight += 71;
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(c.box.scrollTop).toBe(500);
  });

  it('★ 最下部にいる間に画像が読み込まれて背が伸びたら、合わせ直す', () => {
    const { c } = openAtBottom();
    c.box.scrollHeight += 300;
    act(() => { c.el.dispatchEvent(new Event('load')); });   // 画像の load は伝わらないので、捕まえる側 (capture) で受ける
    expect(c.gap()).toBe(0);
  });

  it('上にいる間に画像が読み込まれても、動かさない', () => {
    const { result, c } = openAtBottom();
    c.box.scrollTop = 500;
    act(() => { result.current.handleScroll(); });
    c.box.scrollHeight += 300;
    act(() => { c.el.dispatchEvent(new Event('load')); });
    expect(c.box.scrollTop).toBe(500);
  });
});

/**
 * #507 マルチトークの「すべて最下部へ」。ツールバーから各パネル (iframe) の window へ scroll:bottom を送る
 * ★ 送信後の合図 (滑らか) とは違い、一度に一番下へ合わせ、「最下部にいる」記録も戻す (その後の新着も追いかける)
 */
describe('useMessageScroll — すべて最下部へ (#507)', () => {
  function makeContainer(clientHeight: number, scrollHeight: number) {
    const el = document.createElement('div');
    const box = { clientHeight, scrollHeight, scrollTop: Math.max(0, scrollHeight - clientHeight) };
    Object.defineProperty(el, 'clientHeight', { get: () => box.clientHeight });
    Object.defineProperty(el, 'scrollHeight', { get: () => box.scrollHeight });
    Object.defineProperty(el, 'scrollTop', { get: () => box.scrollTop, set: (v: number) => { box.scrollTop = Math.min(v, box.scrollHeight - box.clientHeight); } });
    return { el, box, gap: () => box.scrollHeight - box.scrollTop - box.clientHeight };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    vi.mocked(api.markRead).mockReset().mockResolvedValue(undefined as never);
    messages = [{ id: 'm0', sender_id: 'other' }];
  });
  afterEach(() => vi.useRealTimers());

  function openScrolledUp() {
    const c = makeContainer(700, 2000);
    const hook = renderHook(() => useMessageScroll('room1'));
    hook.result.current.messagesEndRef.current = { scrollIntoView: vi.fn() } as unknown as HTMLDivElement;
    hook.result.current.messagesContainerRef.current = c.el;
    act(() => { vi.runAllTimers(); });
    c.box.scrollTop = 300;                                   // 上へさかのぼっている
    act(() => { hook.result.current.handleScroll(); });
    return { ...hook, c };
  }

  it('★★ instant の合図で、待たずに一番下へ合わせる (滑らかなスクロールに頼らない)', () => {
    const { c } = openScrolledUp();
    act(() => { window.dispatchEvent(new CustomEvent('scroll:bottom', { detail: { instant: true } })); });
    expect(c.gap()).toBe(0);
  });

  it('★★ 合わせたあとは「最下部にいる」扱いになり、次の新着も追いかける', () => {
    const { rerender, c } = openScrolledUp();
    act(() => { window.dispatchEvent(new CustomEvent('scroll:bottom', { detail: { instant: true } })); });
    c.box.scrollHeight += 218;
    messages = [...messages, { id: 'm1', sender_id: 'other' }];
    rerender();
    expect(c.gap()).toBe(0);
  });

  it('instant の付かない合図 (送信後) は今までどおり滑らかに動かす (メッセージ欄の中だけ)', () => {
    const { result, c } = openScrolledUp();
    (c.el as HTMLElement).scrollTo = vi.fn() as never;
    act(() => { window.dispatchEvent(new CustomEvent('scroll:bottom')); });
    act(() => { vi.runAllTimers(); });
    expect(c.el.scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: 'smooth' });
    expect(result.current.messagesEndRef.current!.scrollIntoView).not.toHaveBeenCalled();
    expect(c.box.scrollTop).toBe(300);
  });

  // ★ scrollIntoView は先祖の入れ物も動かす。マルチトークのパネルでは親の画面まで動き、パネルの上端が切れていた (2026-10-06)
  it('★★ 開いたときの「一番下へ」も、メッセージ欄の外を動かさない (scrollIntoView を使わない)', () => {
    const { result, c } = openScrolledUp();
    expect(result.current.messagesEndRef.current!.scrollIntoView).not.toHaveBeenCalled();
    expect(c.box).toBeTruthy();
  });
});
