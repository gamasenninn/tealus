/**
 * docs/19 §4.4 ② 様子のカード — 見せ分け・空のカードを置かない・AI が今やっていること・30 秒ごとの取り直し
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import {
  visibleCards, healthItems, applyAgentStatus, pruneAgentRuns, abnormalFirst, isWatchAbnormal, isTeamAbnormal,
  AGENT_RUN_STALE_MS, SUMMARY_POLL_MS, SUMMARY_STALE_MS,
  type MonitorSummary,
} from '../src/components/monitor/cardsLogic';
import { StatusCards, useMonitorSummary } from '../src/components/monitor/StatusCards';

const general = (): MonitorSummary => ({
  viewer: 'general',
  health: { core: true, ai: true },
  posts: { today: 12, last10min: 3, week: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${11 + i}`, count: i })), rooms_today: [{ room_id: 'r1', name: '部屋いち', count: 9 }] },
  voice: { today: 4, done: 3, working: 1, error: 0, none: 0 },
  tasks: { open: 5, due: 1 },
});
const admin = (): MonitorSummary => ({
  ...general(), viewer: 'admin',
  health: { core: true, ai: false, rtc: true, courier: null },
  watchdogs: { at: '2026-12-17T05:00:00.000Z', items: [{ id: 'backup', state: 'ok' }, { id: 'radio', state: 'down' }] },
  courier: { at: '2026-12-17T05:00:00.000Z', pending: 2, teams: [{ name: 'a', state: 'ok', pending: 2 }] },
});

describe('visibleCards', () => {
  it('★ 一般の人には見張り・班の便のカードを置かない (空のカードも置かない)', () => {
    expect(visibleCards(general())).toEqual(['health', 'ai', 'rooms', 'voice', 'tasks', 'week']);
  });
  it('管理者には見張り・班の便も', () => {
    expect(visibleCards(admin())).toEqual(['health', 'watch', 'ai', 'rooms', 'voice', 'courier', 'tasks', 'week']);
  });
  it('まだ取れていなければカードの段ごと出さない', () => {
    expect(visibleCards(null)).toEqual([]);
  });
});

describe('healthItems', () => {
  it('一般の人は本体と AI だけ', () => {
    expect(healthItems(general()).map((h) => [h.label, h.state])).toEqual([['本体', 'ok'], ['AI', 'ok']]);
  });
  it('管理者は通話・配達役も。鼓動が無いものは「不明」', () => {
    expect(healthItems(admin()).map((h) => [h.label, h.state])).toEqual([['本体', 'ok'], ['AI', 'bad'], ['通話', 'ok'], ['配達役', 'unknown']]);
  });
});

describe('AI が今やっていること', () => {
  const rooms = new Set(['r1']);
  it('★ 範囲の部屋の表示だけ覚え、idle で消す', () => {
    let m = applyAgentStatus(new Map(), { room_id: 'r1', status: 'thinking', message: '考え中...', display_name: 'アシスタント' }, rooms, 1000);
    m = applyAgentStatus(m, { room_id: 'rX', status: 'thinking', message: 'x', display_name: 'y' }, rooms, 1000);
    expect([...m.keys()]).toEqual(['r1']);
    expect(m.get('r1')).toMatchObject({ who: 'アシスタント', message: '考え中...' });
    m = applyAgentStatus(m, { room_id: 'r1', status: 'idle', message: '', display_name: 'アシスタント' }, rooms, 2000);
    expect(m.size).toBe(0);
  });
  it('古い表示は捨てる (idle が届かなかったときに残り続けない)', () => {
    const m = applyAgentStatus(new Map(), { room_id: 'r1', status: 'thinking', message: 'a', display_name: 'b' }, rooms, 0);
    expect(pruneAgentRuns(m, AGENT_RUN_STALE_MS - 1).size).toBe(1);
    expect(pruneAgentRuns(m, AGENT_RUN_STALE_MS + 1).size).toBe(0);
  });
});

describe('<StatusCards>', () => {
  it('一般の人の画面に「見張り」「班の便」が出ない', () => {
    render(<StatusCards summary={general()} aiRuns={new Map()} roomName={() => '部屋いち'} />);
    expect(screen.queryByText('見張り')).toBeNull();
    expect(screen.queryByText(/班の便/)).toBeNull();
    expect(screen.getByText('動いているもの')).toBeTruthy();
    expect(screen.getByText('部屋いち')).toBeTruthy();
  });
  it('管理者には見張りの down が見える', () => {
    render(<StatusCards summary={admin()} aiRuns={new Map()} roomName={() => ''} />);
    expect(screen.getByText('見張り')).toBeTruthy();
    expect(screen.getByText('radio')).toBeTruthy();
  });
  it('取れていなければ何も描かない', () => {
    const { container } = render(<StatusCards summary={null} aiRuns={new Map()} roomName={() => ''} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('useMonitorSummary', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('★ 30 秒ごとに取り直し、外したら止める', async () => {
    const fetcher = vi.fn(async () => general());
    function Probe() { const { summary: s } = useMonitorSummary(fetcher); return <div>{s ? s.posts?.today : '-'}</div>; }
    const { unmount } = render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(SUMMARY_POLL_MS); await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    unmount();
    await act(async () => { vi.advanceTimersByTime(SUMMARY_POLL_MS * 3); });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('★ 監査 2: 異常を先に・入りきらない分は「ほか n 件 (異常 m)」', () => {
  it('abnormalFirst: 異常を前に、元の順は保つ。max を超えた分は数だけ', () => {
    const items = ['a', 'B', 'c', 'D', 'e', 'f', 'G'].map((id) => ({ id, bad: id === id.toUpperCase() }));
    const r = abnormalFirst(items, (x) => x.bad, 4);
    expect(r.shown.map((x) => x.id)).toEqual(['B', 'D', 'G', 'a']);
    expect(r.rest).toBe(3);
    expect(r.restAbnormal).toBe(0);
    expect(r.abnormal).toBe(3);
    const r2 = abnormalFirst(items, (x) => x.bad, 2);
    expect(r2.shown.map((x) => x.id)).toEqual(['B', 'D']);
    expect(r2.rest).toBe(5);
    expect(r2.restAbnormal).toBe(1);
  });
  it('見張りの異常は ok と skip (稼働時間の外) 以外。班の便は ok でない・新着あり', () => {
    expect(['ok', 'skip', 'down', 'error', 'warn'].map((state) => isWatchAbnormal({ id: 'x', state }))).toEqual([false, false, true, true, true]);
    expect(isTeamAbnormal({ name: 'a', state: 'ok', pending: 0 })).toBe(false);
    expect(isTeamAbnormal({ name: 'a', state: 'ok', pending: 1 })).toBe(true);
    expect(isTeamAbnormal({ name: 'a', state: 'blocked', pending: 0 })).toBe(true);
  });
  it('★ 12 本の見張りの最後が down でも見える (見出しに「異常 1」・まとめの行)', () => {
    const s = admin();
    s.watchdogs = { at: s.watchdogs!.at, items: Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, state: i === 11 ? 'down' : 'ok' })) };
    render(<StatusCards summary={s} aiRuns={new Map()} roomName={() => ''} />);
    expect(screen.getByText('w11')).toBeTruthy();
    expect(screen.getByText('w11').closest('.card')!.querySelector('h3')!.textContent).toMatch(/異常 1/);   // 班の便の見出しにも「異常」が出るので、見張りのカードの中で見る
    expect(screen.getByText(/ほか \d+ 件/)).toBeTruthy();
  });
  it('★ 11 班の最後が blocked でも見える', () => {
    const s = admin();
    s.courier = { at: s.courier!.at, pending: 0, teams: Array.from({ length: 11 }, (_, i) => ({ name: `t${String(i).padStart(2, '0')}`, state: i === 10 ? 'blocked' : 'ok', pending: 0 })) };
    render(<StatusCards summary={s} aiRuns={new Map()} roomName={() => ''} />);
    expect(screen.getByText('t10')).toBeTruthy();
  });
  it('★ 監査 7: skip は灰色の「休み」', () => {
    const s = admin();
    s.watchdogs = { at: s.watchdogs!.at, items: [{ id: 'night', state: 'skip' }] };
    const { container } = render(<StatusCards summary={s} aiRuns={new Map()} roomName={() => ''} />);
    expect(screen.getByText('休み')).toBeTruthy();
    expect(container.querySelector('.dot.off')).not.toBeNull();
  });
});

describe('★ 監査 3: 読めなかった項は「取れません」', () => {
  it('posts・voice・tasks が null なら、そのカードに「取れません」', () => {
    const s = general();
    s.voice = null; s.tasks = null; s.posts = null;
    render(<StatusCards summary={s} aiRuns={new Map()} roomName={() => ''} />);
    expect(screen.getAllByText('取れません').length).toBeGreaterThanOrEqual(4);   // 今日の部屋・声・タスク・今週
  });
  it('今日の部屋だけ読めなければ、そこだけ「取れません」', () => {
    const s = general();
    s.posts = { ...s.posts!, rooms_today: null };
    render(<StatusCards summary={s} aiRuns={new Map()} roomName={() => ''} />);
    expect(screen.getAllByText('取れません')).toHaveLength(1);
  });
});

describe('★ 監査 5: 最後に取れてから 90 秒を超えたら、本体を「不明」にしてカードを薄く', () => {
  it('healthItems(stale) は本体を unknown に', () => {
    expect(healthItems(general(), true)[0]).toEqual({ label: '本体', state: 'unknown' });
    expect(healthItems(general(), false)[0]).toEqual({ label: '本体', state: 'ok' });
  });
  it('stale なら段に印が付く', () => {
    const { container } = render(<StatusCards summary={general()} stale aiRuns={new Map()} roomName={() => ''} />);
    expect(container.querySelector('.panels.stale')).not.toBeNull();
  });
  describe('useMonitorSummary の stale', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    it('取れなくなって 90 秒を超えたら stale、また取れたら戻る', async () => {
      let ok = true;
      const fetcher = vi.fn(async () => { if (!ok) throw new Error('down'); return general(); });
      function Probe() { const { stale } = useMonitorSummary(fetcher); return <div>{stale ? 'STALE' : 'FRESH'}</div>; }
      render(<Probe />);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText('FRESH')).toBeTruthy();
      ok = false;
      await act(async () => { vi.advanceTimersByTime(SUMMARY_STALE_MS + SUMMARY_POLL_MS); await Promise.resolve(); });
      expect(screen.getByText('STALE')).toBeTruthy();
      ok = true;
      await act(async () => { vi.advanceTimersByTime(SUMMARY_POLL_MS); await Promise.resolve(); await Promise.resolve(); });
      expect(screen.getByText('FRESH')).toBeTruthy();
    });
  });
});

describe('好み: applyAgentStatus', () => {
  const rooms = new Set(['r1']);
  it('範囲の外・無い部屋の idle は同じ Map を返す (描き直さない)', () => {
    const m = new Map();
    expect(applyAgentStatus(m, { room_id: 'rX', status: 'thinking', message: 'x' }, rooms, 1)).toBe(m);
    expect(applyAgentStatus(m, { room_id: 'r1', status: 'idle' }, rooms, 1)).toBe(m);
  });
  it('同じ部屋の知らせが来るたびに時刻を新しくする (10 分は「最後の知らせから」)', () => {
    let m = applyAgentStatus(new Map(), { room_id: 'r1', status: 'thinking', message: 'a' }, rooms, 0);
    m = applyAgentStatus(m, { room_id: 'r1', status: 'searching', message: 'a' }, rooms, AGENT_RUN_STALE_MS);
    expect(pruneAgentRuns(m, AGENT_RUN_STALE_MS + 5).size).toBe(1);
  });
});
