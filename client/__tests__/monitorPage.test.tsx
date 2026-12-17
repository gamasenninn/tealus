/**
 * docs/19 モニター画面 `/monitor` — 流れ・会話の窓・絞り込み・読むだけ
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const { handlers, socketEmit, api, auth } = vi.hoisted(() => ({
  handlers: {} as Record<string, (d: unknown) => void>,
  socketEmit: vi.fn(),
  api: { getMonitorRooms: vi.fn(), getMonitorRecent: vi.fn(), getMonitorContext: vi.fn(), getMonitorTerms: vi.fn(), getMonitorSummary: vi.fn(), getMonitorPosts: vi.fn(), listTasks: vi.fn() },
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

  describe('★ §4.5 カードの詳細', () => {
    const sum = (over: Record<string, unknown> = {}) => ({
      viewer: 'general', health: { core: true, ai: true }, beats: { ai: '2026-12-17T05:00:00.000Z' },
      posts: { today: 9, last10min: 1, week: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${11 + i}`, count: i })),
        rooms_today: [{ room_id: 'r1', name: '部屋いち', count: 5 }, { room_id: 'r2', name: '部屋に', count: 4 }] },
      voice: { today: 1, done: 0, working: 1, error: 0, none: 0 }, tasks: { open: 1, due: 0 }, ...over,
    });

    it('今日の部屋のカードを押すと右上に詳細。部屋を押すと流れがその部屋だけになり、✕ で戻る', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      expect(await screen.findByText('本文 a')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: '今日の部屋の詳細' }));
      const detail = await screen.findByTestId('card-detail');
      expect(detail.textContent).toContain('部屋に');
      fireEvent.click(within(detail).getByRole('button', { name: /部屋に/ }));
      await waitFor(() => expect(screen.queryByText('本文 a')).toBeNull());
      expect(screen.getByText(/部屋で絞り込み/)).toBeTruthy();
      fireEvent.click(screen.getByTitle('部屋での絞り込みをやめる'));
      expect(await screen.findByText('本文 a')).toBeTruthy();
    });

    it('★ 詳細と会話の窓は同時に開かない。Esc で閉じる', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '動いているものの詳細' }));
      expect(await screen.findByTestId('card-detail')).toBeTruthy();
      fireEvent.click(await screen.findByText('本文 a'));
      await waitFor(() => expect(screen.queryByTestId('card-detail')).toBeNull());
      expect(await screen.findByText('前の投稿')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '動いているものの詳細' }));
      expect(await screen.findByTestId('card-detail')).toBeTruthy();
      expect(screen.queryByText('前の投稿')).toBeNull();
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('card-detail')).toBeNull());
    });

    it('★ 詳細も 60 秒さわらなければ閉じる (壁の画面)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        api.getMonitorSummary.mockResolvedValue(sum());
        renderPage();
        fireEvent.click(await screen.findByRole('button', { name: '今週の投稿の詳細' }));
        expect(await screen.findByTestId('card-detail')).toBeTruthy();
        await act(async () => { vi.advanceTimersByTime(61_000); });
        expect(screen.queryByTestId('card-detail')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('★ 12-17 19:05 今週の投稿の詳細: 今週・今月を切り替え、日ごとの棒グラフと表。棒に乗せると日付と件数', async () => {
      const month = Array.from({ length: 17 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, count: i === 4 ? 40 : 1 }));
      api.getMonitorSummary.mockResolvedValue(sum({ posts: { ...sum().posts, month } }));
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '今週の投稿の詳細' }));
      const detail = await screen.findByTestId('card-detail');
      expect(within(detail).getByRole('button', { name: '今週' }).getAttribute('aria-pressed')).toBe('true');
      expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(7);
      expect(detail.textContent).toContain('合計 21 件');
      fireEvent.click(within(detail).getByRole('button', { name: '今月' }));
      expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(17);
      expect(detail.textContent).toContain('合計 56 件');
      fireEvent.mouseEnter(within(detail).getAllByTestId('posts-bar')[4]);
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('12/5');
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('40 件');
      // 表 (色だけに頼らない・数を読める)
      expect(within(detail).getByRole('table').textContent).toContain('2026-12-05');
      expect(within(detail).getByRole('columnheader', { name: '件数' })).toBeTruthy();
      // 切り替えると乗せていた棒の札は消え、今日に戻る
      fireEvent.click(within(detail).getByRole('button', { name: '今週' }));
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('12/17');
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('今日');
    });

    it('★ 12-17 19:18 3 か月・6 か月・1 年は選んだときだけ本体に聞く (読み込み中 → 棒)', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      let done!: (v: unknown) => void;
      api.getMonitorPosts.mockImplementation((range: string) => range === '3m'
        ? new Promise((r) => { done = r; })
        : Promise.resolve({ range, unit: 'month', bars: Array.from({ length: 12 }, (_, i) => ({ start: `2026-${String(i + 1).padStart(2, '0')}-01`, count: i === 11 ? 9 : 1 })) }));
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '今週の投稿の詳細' }));
      const detail = await screen.findByTestId('card-detail');
      expect(api.getMonitorPosts).not.toHaveBeenCalled();
      fireEvent.click(within(detail).getByRole('button', { name: '3か月' }));
      expect(api.getMonitorPosts).toHaveBeenCalledWith('3m');
      expect(within(detail).getByRole('button', { name: '3か月' }).getAttribute('aria-pressed')).toBe('true');
      expect(detail.textContent).toContain('読み込み中');
      done({ range: '3m', unit: 'week', bars: Array.from({ length: 13 }, (_, i) => ({ start: new Date(Date.UTC(2026, 8, 21) + i * 7 * 86_400_000).toISOString().slice(0, 10), count: 2 })) });
      await waitFor(() => expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(13));
      expect(detail.textContent).toContain('合計 26 件');
      expect(detail.textContent).toContain('1 週平均');
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('12/14〜12/20');
      fireEvent.mouseEnter(within(detail).getAllByTestId('posts-bar')[0]);
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('9/21〜9/27');
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('2 件');
      fireEvent.click(within(detail).getByRole('button', { name: '1年' }));
      await waitFor(() => expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(12));
      expect(api.getMonitorPosts).toHaveBeenCalledWith('1y');
      expect(within(detail).getByTestId('posts-readout').textContent).toContain('2026年12月');
      expect(within(detail).getByRole('table').textContent).toContain('2026年1月');
      // 今週に戻すと summary の数に戻る (本体には聞かない)
      fireEvent.click(within(detail).getByRole('button', { name: '今週' }));
      expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(7);
      expect(api.getMonitorPosts).toHaveBeenCalledTimes(2);
    });

    it('★ 長い範囲が取れなければ「取れません」と、もう一度のボタン', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      api.getMonitorPosts.mockRejectedValueOnce(new Error('404'));
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '今週の投稿の詳細' }));
      const detail = await screen.findByTestId('card-detail');
      fireEvent.click(within(detail).getByRole('button', { name: '6か月' }));
      await waitFor(() => expect(detail.textContent).toContain('取れません'));
      expect(within(detail).queryAllByTestId('posts-bar')).toHaveLength(0);
      api.getMonitorPosts.mockResolvedValueOnce({ range: '6m', unit: 'week', bars: Array.from({ length: 26 }, (_, i) => ({ start: new Date(Date.UTC(2026, 5, 22) + i * 7 * 86_400_000).toISOString().slice(0, 10), count: 1 })) });
      fireEvent.click(within(detail).getByRole('button', { name: 'もう一度' }));
      await waitFor(() => expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(26));
    });

    it('★ 古い本体 (今月を返さない) なら「今月」は押せない', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '今週の投稿の詳細' }));
      const detail = await screen.findByTestId('card-detail');
      expect((within(detail).getByRole('button', { name: '今月' }) as HTMLButtonElement).disabled).toBe(true);
      expect(within(detail).getAllByTestId('posts-bar')).toHaveLength(7);
    });

    it('★ 監査 5: 一般の人の「動いているもの」の詳細に配達役の行は出ない', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '動いているものの詳細' }));
      const detail = await screen.findByTestId('card-detail');
      expect(detail.textContent).toContain('AI の鼓動');
      expect(detail.textContent).not.toContain('配達役');
    });

    it('★ 監査 1・2: 部屋の絞り込みの札は「読み込んである分だけ」と書く。範囲に無い部屋は押しても絞らない', async () => {
      api.getMonitorSummary.mockResolvedValue(sum({ posts: { ...sum().posts, rooms_today: [{ room_id: 'r1', name: '部屋いち', count: 5 }, { room_id: 'r-gone', name: '外れた部屋', count: 3 }] } }));
      renderPage();
      expect(await screen.findByText('本文 a')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: '今日の部屋の詳細' }));
      const detail = await screen.findByTestId('card-detail');
      fireEvent.click(within(detail).getByRole('button', { name: /外れた部屋/ }));
      expect(screen.queryByText(/部屋で絞り込み/)).toBeNull();
      fireEvent.click(within(detail).getByRole('button', { name: /部屋いち/ }));
      expect((await screen.findByText(/部屋で絞り込み/)).closest('button')!.textContent).toContain('読み込んである分だけ');
    });

    it('★ 監査 1: 絞っている部屋が範囲から外れたら絞り込みを外す', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      expect(await screen.findByText('本文 a')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: '今日の部屋の詳細' }));
      fireEvent.click(within(await screen.findByTestId('card-detail')).getByRole('button', { name: /部屋いち/ }));
      expect(await screen.findByText(/部屋で絞り込み/)).toBeTruthy();
      api.getMonitorRooms.mockResolvedValue({ rooms: [{ id: 'r2', name: '部屋に' }] });
      api.getMonitorRecent.mockResolvedValue({ messages: [m('b', { room_id: 'r2', room_name: '部屋に' })] });
      await act(async () => { handlers['monitor:rooms-changed']({ room_id: 'r1' }); });
      await waitFor(() => expect(screen.queryByText(/部屋で絞り込み/)).toBeNull());
      expect(await screen.findByText('本文 b')).toBeTruthy();
    });

    it('★ 監査 3: 部屋の絞り込みも 60 秒さわらなければ外れる (壁の画面は全部の流れに戻る)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        api.getMonitorSummary.mockResolvedValue(sum());
        renderPage();
        expect(await screen.findByText('本文 a')).toBeTruthy();
        fireEvent.click(await screen.findByRole('button', { name: '今日の部屋の詳細' }));
        fireEvent.click(within(await screen.findByTestId('card-detail')).getByRole('button', { name: /部屋に/ }));
        expect(await screen.findByText(/部屋で絞り込み/)).toBeTruthy();
        await act(async () => { vi.advanceTimersByTime(61_000); });
        expect(screen.queryByText(/部屋で絞り込み/)).toBeNull();
        expect(screen.getByText('本文 a')).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it('★ 監査 5: AI の詳細の部屋を押すと、流れがその部屋だけになる', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      expect(await screen.findByText('本文 a')).toBeTruthy();
      await waitFor(() => expect(handlers['agent:status']).toBeTruthy());
      act(() => { handlers['agent:status']({ agent_id: 'bot', room_id: 'r2', status: 'thinking', message: '考え中...', display_name: 'アシスタント' }); });
      fireEvent.click(await screen.findByRole('button', { name: 'AI が今やっていることの詳細' }));
      fireEvent.click(within(await screen.findByTestId('card-detail')).getByRole('button', { name: /考え中/ }));
      await waitFor(() => expect(screen.queryByText('本文 a')).toBeNull());
      expect(screen.getByText(/部屋で絞り込み/)).toBeTruthy();
    });

    it('好み: 会話の窓を開いていなければ、カードを押しても流れの位置を戻さない', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      renderPage();
      expect(await screen.findByText('本文 a')).toBeTruthy();
      const rowsEl = document.querySelector('.rows') as HTMLElement;
      rowsEl.scrollTop = 120;
      fireEvent.click(await screen.findByRole('button', { name: '今週の投稿の詳細' }));
      expect(rowsEl.scrollTop).toBe(120);
    });

    it('タスクの詳細は自分の残りのタスクを期限順に (書く道具は無い)', async () => {
      api.getMonitorSummary.mockResolvedValue(sum());
      api.listTasks.mockResolvedValue({ tasks: [{ id: 't1', title: '見積もりを出す', status: 'open', due_date: '2026-12-18' }, { id: 't2', title: '電話', status: 'open', due_date: null }] });
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'タスクの詳細' }));
      const detail = await screen.findByTestId('card-detail');
      expect(await within(detail).findByText('見積もりを出す')).toBeTruthy();
      expect(api.listTasks).toHaveBeenCalledWith({ status: 'open' });
      expect(within(detail).queryByRole('checkbox')).toBeNull();
    });
  });
});

describe('★ 12-17 境界をずらせる (docs/19 §3)', () => {
  beforeEach(() => localStorage.clear());
  it('図が無ければ縦の境界だけ・あれば上下の境界も', async () => {
    const { unmount } = renderPage();
    await screen.findByText('本文 a');
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    unmount();
    api.getMonitorTerms.mockResolvedValue({ terms: [{ id: '本文', kind: 'role', aliases: [] }], links: [] });
    renderPage();
    await waitFor(() => expect(screen.getAllByRole('separator')).toHaveLength(2));
  });
  it('しまった割合で開き、矢印で動かすとしまい直す・2 回押しで元に戻す', async () => {
    localStorage.setItem('monitor.split.col', '0.4');
    const { container } = renderPage();
    await screen.findByText('本文 a');
    const main = container.querySelector('.mon-main') as HTMLElement;
    expect(main.style.gridTemplateColumns).toContain('(0,400fr)');
    const sep = screen.getByRole('separator', { name: /流れと右/ });
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(localStorage.getItem('monitor.split.col')).toBe('0.42');
    expect(main.style.gridTemplateColumns).toContain('(0,420fr)');
    fireEvent.doubleClick(sep);
    expect(localStorage.getItem('monitor.split.col')).toBeNull();
    expect(main.style.gridTemplateColumns).toBe('');
  });
});
