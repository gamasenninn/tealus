/**
 * docs/19 モニター画面 `/monitor` — 流れ・会話の窓・絞り込み・読むだけ
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const { handlers, socketEmit, api, auth } = vi.hoisted(() => ({
  handlers: {} as Record<string, (d: unknown) => void>,
  socketEmit: vi.fn(),
  api: { getMonitorRooms: vi.fn(), getMonitorRecent: vi.fn(), getMonitorContext: vi.fn(), getMonitorTerms: vi.fn(), getMonitorSummary: vi.fn() },
  auth: { state: { user: { id: 'me', display_name: '見る人' }, isLoading: false } as { user: { id: string; display_name: string } | null; isLoading: boolean } },
}));
vi.mock('../src/services/monitorSocket', () => ({
  connectMonitorSocket: () => ({
    on: (ev: string, fn: (d: unknown) => void) => { handlers[ev] = fn; },
    emit: socketEmit, removeAllListeners: vi.fn(), disconnect: vi.fn(),
  }),
}));

vi.mock('../src/services/api', () => ({ api }));
const chatSocket = vi.hoisted(() => ({ disconnectSocket: vi.fn() }));
vi.mock('../src/services/socket', () => chatSocket);

vi.mock('../src/stores/authStore', () => ({ useAuthStore: () => auth.state }));

import MonitorPage from '../src/components/monitor/MonitorPage';

// jsdom には canvas が無い (図と背景は描かずに動く。描けない環境でも画面は出る)
HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement['getContext'];

const m = (id: string, over: Record<string, unknown> = {}) => ({
  id, room_id: 'r1', room_name: '部屋いち', sender_id: 'u1', sender_display_name: '送った人', type: 'text', content: `本文 ${id}`,
  created_at: new Date().toISOString(), ...over,
});

const renderPage = () => render(
  <MemoryRouter initialEntries={['/monitor']}>
    <Routes>
      <Route path="/monitor" element={<MonitorPage />} />
      <Route path="/login" element={<div>ログイン画面</div>} />
      <Route path="/rooms/:id" element={<div>部屋の画面</div>} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(handlers)) delete handlers[k];
  auth.state = { user: { id: 'me', display_name: '見る人' }, isLoading: false };
  api.getMonitorRooms.mockResolvedValue({ rooms: [{ id: 'r1', name: '部屋いち' }, { id: 'r2', name: '部屋に' }] });
  api.getMonitorRecent.mockResolvedValue({ messages: [m('a'), m('b', { room_id: 'r2', room_name: '部屋に', type: 'voice', content: null, transcription: { status: 'processing' } })] });
  api.getMonitorTerms.mockResolvedValue({ terms: [], links: [] });
  api.getMonitorSummary.mockRejectedValue(new Error('まだ無い'));   // 取れない間は受け取った分で数える (カードの段は出さない)
  api.getMonitorContext.mockResolvedValue({ room: { id: 'r1', name: '部屋いち' }, focus_id: 'a', messages: [m('z', { content: '前の投稿' }), m('a')] });
});

describe('/monitor', () => {
  it('★ チャットの socket を切る (管理者のチャットの socket は全部屋に入るので、モニターの画面では持たない。docs/19 §4.3)', () => {
    renderPage();
    expect(chatSocket.disconnectSocket).toHaveBeenCalled();
  });

  it('★ 「この部屋を開く」は画面を読み直す移り方 (チャットの socket をつなぎ直してから部屋を開く)', async () => {
    renderPage();
    fireEvent.click(await screen.findByText('本文 a'));
    const link = await screen.findByText(/この部屋を開く/);
    expect(link.closest('a')?.getAttribute('href')).toBe('/rooms/r1');
    expect(link.closest('a')?.getAttribute('data-reload')).toBe('1');
  });

  it('ログインしていなければ /login へ', () => {
    auth.state = { user: null, isLoading: false };
    renderPage();
    expect(screen.getByText('ログイン画面')).toBeTruthy();
  });

  it('最新の行を出し、見ている人と部屋の数を書く。文字起こし中の印', async () => {
    renderPage();
    expect(await screen.findByText('本文 a')).toBeTruthy();
    expect(screen.getByText('文字起こし中')).toBeTruthy();
    expect(screen.getByText(/見ている人: 見る人 \(部屋 2\)/)).toBeTruthy();
    expect(api.getMonitorRecent).toHaveBeenCalledWith(80);
  });

  it('★ 新しい投稿が socket で届くと上に入る。一覧に無い部屋の投稿は捨てる', async () => {
    renderPage();
    await screen.findByText('本文 a');
    act(() => { handlers['message:new'](m('c')); });
    act(() => { handlers['message:new'](m('x', { room_id: 'other' })); });
    expect(screen.getByText('本文 c')).toBeTruthy();
    expect(screen.queryByText('本文 x')).toBeNull();
    const bodies = [...document.querySelectorAll('.row')].map((r) => r.getAttribute('data-id'));
    expect(bodies[0]).toBe('c');
  });

  it('★ マウスを乗せている間は流れを止め、新着 N 件に溜める。離すと入る', async () => {
    renderPage();
    await screen.findByText('本文 a');
    fireEvent.mouseEnter(document.querySelector('.rows')!);
    act(() => { handlers['message:new'](m('c')); });
    expect(screen.queryByText('本文 c')).toBeNull();
    expect(screen.getByText(/新着 1 件/)).toBeTruthy();
    fireEvent.mouseLeave(document.querySelector('.rows')!);
    expect(await screen.findByText('本文 c')).toBeTruthy();
  });

  it('★ 行を選ぶと会話の窓 (前後を読む)・この部屋を開くはチャットの部屋へ。Esc で閉じる', async () => {
    renderPage();
    fireEvent.click(await screen.findByText('本文 a'));
    expect(api.getMonitorContext).toHaveBeenCalledWith('a', 8, 4);
    expect(await screen.findByText('前の投稿')).toBeTruthy();
    expect(document.querySelector('.msg.focus')).toBeTruthy();
    const link = screen.getByText(/この部屋を開く/);
    expect(link.getAttribute('href')).toBe('/rooms/r1');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('前の投稿')).toBeNull();
  });

  it('会話が範囲の外 (404) なら、そう書く', async () => {
    api.getMonitorContext.mockRejectedValue(Object.assign(new Error('x'), { status: 404 }));
    renderPage();
    fireEvent.click(await screen.findByText('本文 a'));
    expect(await screen.findByText('この投稿はモニターでは開けません')).toBeTruthy();
  });

  it('絞り込み: 声 だけ', async () => {
    renderPage();
    await screen.findByText('本文 a');
    fireEvent.click(screen.getByRole('button', { name: '声' }));
    expect(screen.queryByText('本文 a')).toBeNull();
    expect(screen.getByText('文字起こし中')).toBeTruthy();
  });

  it('★ 直し・消し・文字起こしの済みを反映する', async () => {
    renderPage();
    await screen.findByText('本文 a');
    act(() => { handlers['message:updated']({ message_id: 'a', content: '直した', is_edited: true }); });
    expect(screen.getByText('直した')).toBeTruthy();
    act(() => { handlers['voice:transcription']({ message_id: 'b', status: 'done', formatted_text: '声の中身' }); });
    expect(screen.getByText('声の中身')).toBeTruthy();
    act(() => { handlers['message:deleted']({ message_id: 'a' }); });
    expect(screen.queryByText('直した')).toBeNull();
  });

  it('★ つなぎ直したら最新を取り直す。切れている間は「つなぎ直し中」', async () => {
    renderPage();
    await screen.findByText('本文 a');
    act(() => { handlers.connect(undefined); handlers.disconnect(undefined); });
    expect(screen.getAllByText('つなぎ直し中').length).toBeGreaterThan(0);
    act(() => { handlers.connect(undefined); });
    await waitFor(() => expect(api.getMonitorRecent).toHaveBeenCalledTimes(2));
  });

  it('★ 読むだけ: socket に何も送らない (room:join も既読も)', async () => {
    renderPage();
    fireEvent.click(await screen.findByText('本文 a'));
    await screen.findByText('前の投稿');
    expect(socketEmit).not.toHaveBeenCalled();
  });

  it('辞書が無ければ図を出さない。あれば言葉に印を付け、言葉の数を出す', async () => {
    const { unmount } = renderPage();
    await screen.findByText('本文 a');
    expect(screen.queryByText('言葉のつながり')).toBeNull();
    unmount();
    api.getMonitorTerms.mockResolvedValue({ terms: [{ id: '本文', kind: 'role', aliases: [] }, { id: '別', kind: 'location', aliases: [] }], links: [{ s: '本文', t: '別' }] });
    renderPage();
    expect(await screen.findByText('言葉のつながり')).toBeTruthy();
    await waitFor(() => expect(document.querySelectorAll('.row .tm').length).toBeGreaterThan(0));
  });

  it('★ 監査 (1): 「ホームに公開」を外しても行は消えない (is_published はお知らせの公開の印で、下書きではない)', async () => {
    renderPage();
    await screen.findByText('本文 a');
    act(() => { handlers['message:published']?.({ message_id: 'a', is_published: false }); });
    expect(screen.getByText('本文 a')).toBeTruthy();
  });

  it('★ 監査 (2): 続けて選んだとき、前に選んだ行の会話が後から届いても出さない (今選んでいる行の会話だけ)', async () => {
    let releaseA: (v: unknown) => void = () => {};
    api.getMonitorRecent.mockResolvedValue({ messages: [m('a'), m('b2', { content: '本文 b2' })] });
    api.getMonitorContext.mockImplementation((id: string) => id === 'a'
      ? new Promise((res) => { releaseA = res; })
      : Promise.resolve({ room: { id: 'r1', name: '部屋いち' }, focus_id: 'b2', messages: [m('b2', { content: 'b2 の会話' })] }));
    renderPage();
    fireEvent.click(await screen.findByText('本文 a'));
    fireEvent.click(screen.getByText('本文 b2'));
    expect(await screen.findByText('b2 の会話')).toBeTruthy();
    await act(async () => { releaseA({ room: { id: 'r1', name: '部屋いち' }, focus_id: 'a', messages: [m('a', { content: 'a の会話' })] }); });
    expect(screen.queryByText('a の会話')).toBeNull();
    expect(screen.getByText('b2 の会話')).toBeTruthy();
  });

  it('★ 監査 (2): 閉じた後に届いた会話は出さない', async () => {
    let release: (v: unknown) => void = () => {};
    api.getMonitorContext.mockImplementation(() => new Promise((res) => { release = res; }));
    renderPage();
    fireEvent.click(await screen.findByText('本文 a'));
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => { release({ room: { id: 'r1', name: '部屋いち' }, focus_id: 'a', messages: [m('z', { content: '遅れた会話' })] }); });
    expect(screen.queryByText('遅れた会話')).toBeNull();
    expect(document.querySelector('.row.same')).toBeNull();
  });

  it('★ 監査 (3): 「部屋が変わった」が届いたら一覧と直近を取り直し、外れた部屋の行を落とす (会話の窓も閉じる)', async () => {
    renderPage();
    await screen.findByText('本文 a');
    fireEvent.click(screen.getByText('本文 a'));
    await screen.findByText('前の投稿');
    api.getMonitorRooms.mockResolvedValue({ rooms: [{ id: 'r2', name: '部屋に' }] });
    api.getMonitorRecent.mockResolvedValue({ messages: [m('b', { room_id: 'r2', room_name: '部屋に', type: 'voice', content: null, transcription: { status: 'processing' } })] });
    await act(async () => { handlers['monitor:rooms-changed']({ room_id: 'r1' }); });
    await waitFor(() => expect(screen.queryByText('本文 a')).toBeNull());
    expect(screen.queryByText('前の投稿')).toBeNull();
    expect(screen.getByText(/部屋 1\)/)).toBeTruthy();
  });

  it('★ 監査 (8): マウスが流れの上に置かれたまま 60 秒動かなければ、止めるのをやめる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      await screen.findByText('本文 a');
      fireEvent.mouseEnter(document.querySelector('.rows')!);
      act(() => { handlers['message:new'](m('c')); });
      expect(screen.queryByText('本文 c')).toBeNull();
      await act(async () => { vi.advanceTimersByTime(61_000); });
      expect(screen.getByText('本文 c')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ ② 様子のカード: 本体の数をヘッダに出し、カードの段を置く。AI の表示は範囲の部屋の分だけ', async () => {
    api.getMonitorSummary.mockResolvedValue({
      viewer: 'general', health: { core: true, ai: true },
      posts: { today: 321, last10min: 7, week: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${11 + i}`, count: i })), rooms_today: [{ room_id: 'r1', name: '部屋いち', count: 300 }] },
      voice: { today: 1, done: 1, working: 0, error: 0 }, tasks: { open: 2, due: 0 },
    });
    renderPage();
    expect(await screen.findByText('321')).toBeTruthy();
    expect(screen.getByText('動いているもの')).toBeTruthy();
    expect(screen.queryByText('見張り')).toBeNull();
    await waitFor(() => expect(handlers['agent:status']).toBeTruthy());
    act(() => { handlers['agent:status']({ agent_id: 'bot', room_id: 'r1', status: 'thinking', message: '考え中...', display_name: 'アシスタント' }); });
    act(() => { handlers['agent:status']({ agent_id: 'bot', room_id: 'r-outside', status: 'thinking', message: '外の部屋', display_name: 'アシスタント' }); });
    expect(await screen.findByText(/考え中\.\.\./)).toBeTruthy();
    expect(screen.queryByText(/外の部屋/)).toBeNull();
  });
});
