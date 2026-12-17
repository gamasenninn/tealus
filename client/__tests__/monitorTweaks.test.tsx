/**
 * 12-17 17:00 小野さんの 3 つ: 班の便の色の印・タスクを部屋ごとに・境界をずらせる (docs/19 §3)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { useRef, useState } from 'react';
import { teamState, isTeamAbnormal, tasksByRoom, type MonitorSummary } from '../src/components/monitor/cardsLogic';
import { StatusCards } from '../src/components/monitor/StatusCards';
import { clampRatio, loadRatio, saveRatio, ratioFromPointer, splitTemplate } from '../src/components/monitor/splitLogic';
import { Splitter } from '../src/components/monitor/Splitter';

// jsdom には PointerEvent が無い (clientX が落ちる) ので MouseEvent で代える
if (typeof window.PointerEvent === 'undefined') {
  (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = class extends MouseEvent {} as typeof MouseEvent;
}

describe('班の便の状態 (配達役が送る idle・busy など)', () => {
  it('状態ごとに色と言葉。知らない状態は灰色でそのままの文字', () => {
    expect(teamState('idle')).toEqual({ dot: 'ok', label: '待機' });
    expect(teamState('delivered')).toEqual({ dot: 'ok', label: '届けた' });
    expect(teamState('busy')).toEqual({ dot: 'busy', label: '作業中' });
    expect(teamState('held').dot).toBe('warn');
    expect(teamState('missing').dot).toBe('warn');
    expect(teamState('unknown').dot).toBe('warn');
    expect(teamState('blocked').dot).toBe('bad');
    expect(teamState('unreadable').dot).toBe('bad');
    expect(teamState('failed').dot).toBe('bad');
    expect(teamState('zzz')).toEqual({ dot: 'off', label: 'zzz' });
  });
  it('★ idle・busy・delivered は異常ではない (前は ok 以外を全部異常にしていた = 全部の班が異常に見えた)', () => {
    for (const state of ['idle', 'busy', 'delivered', 'ok']) expect(isTeamAbnormal({ name: 'a', state, pending: 0 })).toBe(false);
    for (const state of ['blocked', 'missing', 'unknown', 'held', 'unreadable', 'failed', 'zzz']) expect(isTeamAbnormal({ name: 'a', state, pending: 0 })).toBe(true);
    expect(isTeamAbnormal({ name: 'a', state: 'idle', pending: 2 })).toBe(true);
  });
  it('カードに色の印が付く (12-17 19:34 から札。カードの札は名前と色の印、言葉は乗せると出る。詳細の札には言葉も出す)', () => {
    const s: MonitorSummary = {
      viewer: 'admin', health: { core: true, ai: true }, posts: null, voice: null, tasks: null,
      courier: { at: '2026-12-17T05:00:00.000Z', pending: 0, teams: [{ name: 't1', state: 'idle', pending: 0 }, { name: 't2', state: 'busy', pending: 0 }, { name: 't3', state: 'blocked', pending: 0 }] },
    };
    const { container } = render(<StatusCards summary={s} aiRuns={new Map()} roomName={() => ''} />);
    const tip = (name: string) => screen.getByText(name).closest('.team-tile')!.getAttribute('title');
    expect(tip('t1')).toContain('待機');
    expect(tip('t2')).toContain('作業中');
    expect(tip('t3')).toContain('止まっている');
    expect(container.querySelector('.dot.busy')).not.toBeNull();
    expect(container.querySelector('.dot.bad')).not.toBeNull();
    expect(screen.getByText(/異常 1/)).toBeTruthy();
  });
});

describe('★ 見直しの直し', () => {
  it('5: 作業中で新着あり (順番待ち) は異常ではない。待機中の新着は異常', () => {
    expect(isTeamAbnormal({ state: 'busy', pending: 2 } as never)).toBe(false);
    expect(isTeamAbnormal({ state: 'idle', pending: 1 } as never)).toBe(true);
  });
  it('好み: constructor などの名前の状態も知らない状態として扱う', () => {
    expect(teamState('constructor')).toEqual({ dot: 'off', label: 'constructor' });
    expect(teamState('toString')).toEqual({ dot: 'off', label: 'toString' });
  });
  it('好み: 空・空白のしまった値は「まだ動かしていない」(null)', () => {
    localStorage.setItem('monitor.t.blank', '');
    expect(loadRatio('monitor.t.blank', 0.25, 0.8)).toBeNull();
    localStorage.setItem('monitor.t.blank', '  ');
    expect(loadRatio('monitor.t.blank', 0.25, 0.8)).toBeNull();
    localStorage.removeItem('monitor.t.blank');
  });
  it('好み: 部屋は ID で分ける (同じ名前の別の部屋・「部屋なし」という名前の部屋を混ぜない)', () => {
    const g = tasksByRoom([
      { status: 'open', due_date: null, room_id: 'a', room_name: '同じ名' },
      { status: 'open', due_date: null, room_id: 'b', room_name: '同じ名' },
      { status: 'open', due_date: null, room_id: 'c', room_name: '部屋なし' },
      { status: 'open', due_date: null, room_id: null, room_name: null },
    ] as never);
    expect(g).toHaveLength(4);
    expect(g[g.length - 1]).toMatchObject({ room: '部屋なし', key: '' });
  });
  it('2: 割合は丸めずに fr にする (大きい画面でカクカクしない)', () => {
    expect(splitTemplate(0.613)).toBe('minmax(0,613fr) 6px minmax(0,387fr)');
  });
});

describe('タスクを部屋ごとに', () => {
  it('部屋の名前で分け、中は期限の近い順。部屋が無い・名前が見えないものは「部屋なし」で最後', () => {
    const t = (id: string, room_name: string | null, due_date: string | null) => ({ id, room_name, due_date, status: 'open' as const });
    const g = tasksByRoom([t('1', '部屋B', '2026-12-20'), t('2', null, '2026-12-18'), t('3', '部屋A', null), t('4', '部屋B', '2026-12-18'), t('5', '部屋A', '2026-12-19')]);
    expect(g.map((x) => x.room)).toEqual(['部屋A', '部屋B', '部屋なし']);
    expect(g[0].tasks.map((x) => x.id)).toEqual(['5', '3']);
    expect(g[1].tasks.map((x) => x.id)).toEqual(['4', '1']);
    expect(g[2].tasks.map((x) => x.id)).toEqual(['2']);
  });
});

describe('境界の割合', () => {
  beforeEach(() => localStorage.clear());
  it('範囲に収める', () => {
    expect(clampRatio(0.1, 0.25, 0.8)).toBe(0.25);
    expect(clampRatio(0.9, 0.25, 0.8)).toBe(0.8);
    expect(clampRatio(0.5, 0.25, 0.8)).toBe(0.5);
  });
  it('しまう・読む (monitor. で始まる鍵)・壊れた値は無かったことに', () => {
    expect(loadRatio('monitor.split.col', 0.25, 0.8)).toBeNull();
    saveRatio('monitor.split.col', 0.42);
    expect(localStorage.getItem('monitor.split.col')).toBe('0.42');
    expect(loadRatio('monitor.split.col', 0.25, 0.8)).toBe(0.42);
    localStorage.setItem('monitor.split.col', 'xx');
    expect(loadRatio('monitor.split.col', 0.25, 0.8)).toBeNull();
    saveRatio('monitor.split.col', null);
    expect(localStorage.getItem('monitor.split.col')).toBeNull();
  });
  it('指の位置から割合', () => {
    expect(ratioFromPointer(300, 100, 400)).toBe(0.5);
    expect(ratioFromPointer(50, 100, 400)).toBe(0);
    expect(ratioFromPointer(900, 100, 400)).toBe(1);
  });
});

function Harness({ orientation = 'vertical' as 'vertical' | 'horizontal', onAct = () => {}, onCommit = (_r: number | null) => {} }) {
  const box = useRef<HTMLDivElement>(null);
  const [r, setR] = useState<number | null>(null);
  return (
    <div ref={box}>
      <Splitter orientation={orientation} containerRef={box} value={r} fallback={0.6} min={0.25} max={0.8} onChange={setR} onCommit={onCommit} onActivity={onAct} label="境界" />
      <output>{r === null ? 'null' : r.toFixed(2)}</output>
    </div>
  );
}

describe('Splitter', () => {
  it('矢印で動き、2 回押しで元に戻す。動かすと onActivity', () => {
    let acts = 0;
    render(<Harness onAct={() => { acts++; }} />);
    const sep = screen.getByRole('separator');
    expect(sep.getAttribute('aria-orientation')).toBe('vertical');
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(screen.getByText('0.62')).toBeTruthy();
    fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    expect(screen.getByText('0.58')).toBeTruthy();
    expect(acts).toBe(3);
    fireEvent.doubleClick(sep);
    expect(screen.getByText('null')).toBeTruthy();
  });
  it('横の境界は上下の矢印', () => {
    render(<Harness orientation="horizontal" />);
    const sep = screen.getByRole('separator');
    fireEvent.keyDown(sep, { key: 'ArrowDown' });
    expect(screen.getByText('0.62')).toBeTruthy();
  });
  const boxOf = (sep: HTMLElement) => {
    const box = sep.parentElement!;
    box.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 500, right: 1000, bottom: 500, x: 0, y: 0, toJSON: () => ({}) });
    return box;
  };
  it('引っぱると指の位置の割合 (範囲に収める)', async () => {
    render(<Harness />);
    const sep = screen.getByRole('separator');
    boxOf(sep);
    fireEvent.pointerDown(sep, { clientX: 600, pointerId: 1, button: 0, buttons: 1 });
    fireEvent.pointerMove(window, { clientX: 700, pointerId: 1, buttons: 1 });
    await waitFor(() => expect(screen.getByText('0.70')).toBeTruthy());
    fireEvent.pointerMove(window, { clientX: 50, pointerId: 1, buttons: 1 });
    await waitFor(() => expect(screen.getByText('0.25')).toBeTruthy());
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 700, pointerId: 1, buttons: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByText('0.25')).toBeTruthy();   // 離したら動かない
  });
  it('★ 見直し 4: しまう (onCommit) のは離したときだけ・最後の値で 1 回。矢印と 2 回押しはその場で', async () => {
    const commits: Array<number | null> = [];
    render(<Harness onCommit={(r) => commits.push(r)} />);
    const sep = screen.getByRole('separator');
    boxOf(sep);
    fireEvent.pointerDown(sep, { clientX: 600, pointerId: 1, button: 0, buttons: 1 });
    fireEvent.pointerMove(window, { clientX: 650, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(window, { clientX: 700, pointerId: 1, buttons: 1 });
    expect(commits).toEqual([]);
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 700 });
    expect(commits).toEqual([0.7]);
    await waitFor(() => expect(screen.getByText('0.70')).toBeTruthy());
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(commits).toEqual([0.7, 0.72]);
    fireEvent.doubleClick(sep);
    expect(commits).toEqual([0.7, 0.72, null]);
  });
  it('★ 見直し 3: 左ボタン以外では始めない・ボタンが離れていたら・窓が外れたら引っぱりを終える', async () => {
    const commits: Array<number | null> = [];
    render(<Harness onCommit={(r) => commits.push(r)} />);
    const sep = screen.getByRole('separator');
    boxOf(sep);
    fireEvent.pointerDown(sep, { clientX: 600, pointerId: 1, button: 2, buttons: 2 });
    fireEvent.pointerMove(window, { clientX: 700, pointerId: 1, buttons: 2 });
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByText('null')).toBeTruthy();
    // 押したまま move の途中でボタンが離れていた (pointerup を取りこぼした)
    fireEvent.pointerDown(sep, { clientX: 600, pointerId: 1, button: 0, buttons: 1 });
    fireEvent.pointerMove(window, { clientX: 700, pointerId: 1, buttons: 1 });
    await waitFor(() => expect(screen.getByText('0.70')).toBeTruthy());
    fireEvent.pointerMove(window, { clientX: 400, pointerId: 1, buttons: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 1, buttons: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByText('0.70')).toBeTruthy();
    expect(commits).toEqual([0.7]);
    // 窓が外れた (Alt+Tab)
    fireEvent.pointerDown(sep, { clientX: 600, pointerId: 1, button: 0, buttons: 1 });
    act(() => { window.dispatchEvent(new Event('blur')); });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 1, buttons: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByText('0.70')).toBeTruthy();
  });
});
