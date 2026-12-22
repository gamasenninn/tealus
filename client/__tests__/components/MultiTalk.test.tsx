/**
 * #502 マルチトーク: 一覧は左の RoomList 1 つだけ。MultiTalk は「開いて」を受け取ってパネルにする
 */
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// docs/16 §5.1 タスクの帯の中身 (TaskPage) が読む。帯を出さない試験では呼ばれない
const api = vi.hoisted(() => ({
  listTasks: vi.fn(async () => ({ tasks: [{
    id: 't1', number: 1, title: 'ビルドしてよいか', section: 'decide', room_id: 'r1', room_name: '営業', note: null, status: 'open',
    source_message_ids: ['m1'], ai_suggests_done: false, owner_id: 'me', created_by: 'me', done_at: null, done_by: null,
    sort_order: 0, due_date: null, created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-26T00:00:00Z',
  }] })),
  listSharedTasks: vi.fn(async () => ({ tasks: [] })),
}));
vi.mock('../../src/services/api', () => ({ api }));
import MultiTalk from '../../src/components/multi/MultiTalk';
import { useMultiTalkStore } from '../../src/stores/multiTalkStore';
import { useAuthStore } from '../../src/stores/authStore';
import { useRoomStore } from '../../src/stores/roomStore';

function renderMulti() {
  return render(<MemoryRouter initialEntries={['/multi']}><MultiTalk /></MemoryRouter>);
}

beforeEach(() => {
  // jsdom に無い。PWA (standalone) でないときの値を返す
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as never;
  localStorage.removeItem('multiTalkPanels:me');
  localStorage.removeItem('multiTalkPanels');
  useAuthStore.setState({ user: { id: 'me', role: 'user', display_name: '私' } } as never);
  useRoomStore.setState({ rooms: [] } as never);
  useMultiTalkStore.setState({ pendingOpen: null, openRoomIds: [], sidebarHidden: false, tasksOpen: false, tasksWidth: 360 });
});

describe('MultiTalk (#502)', () => {
  it('★★ 内側の一覧 (「トーク」が 2 つ目) を持たない', () => {
    const { container } = renderMulti();
    expect(container.querySelector('.multi-sidebar')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'トーク' })).toBeNull();
  });

  it('★ 改善ループ 138: お客様にはタスクのボタンも帯も出さない (本体も 403)', () => {
    useAuthStore.setState({ user: { id: 'g', role: 'guest', display_name: '客' } } as never);
    useMultiTalkStore.setState({ tasksOpen: true });
    const { container } = renderMulti();
    expect(screen.queryByTitle('タスクを出す')).toBeNull();
    expect(screen.queryByTitle('タスクを隠す')).toBeNull();
    expect(container.querySelector('.task-page')).toBeNull();
  });

  it('★ 左の一覧からの「開いて」でパネルが増え、開いている部屋を店に知らせる', () => {
    const { container } = renderMulti();
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    expect(container.querySelector('iframe')?.getAttribute('title')).toBe('営業');
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('/rooms/r1?embed=true');
    expect(useMultiTalkStore.getState().openRoomIds).toEqual(['r1']);
    expect(useMultiTalkStore.getState().pendingOpen).toBeNull();
  });

  it('★ 同じ部屋をもう一度押しても、パネルは増えない', () => {
    const { container } = renderMulti();
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(1);
  });

  it('★ パネルを閉じると、開いている部屋からも外れる', () => {
    const { container } = renderMulti();
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    fireEvent.click(container.querySelector('.multi-panel-close')!);
    expect(useMultiTalkStore.getState().openRoomIds).toEqual([]);
  });

  it('★ ツールバーのボタンで左の一覧を隠す / 出す', () => {
    renderMulti();
    fireEvent.click(screen.getByTitle('一覧を隠す'));
    expect(useMultiTalkStore.getState().sidebarHidden).toBe(true);
    fireEvent.click(screen.getByTitle('一覧を出す'));
    expect(useMultiTalkStore.getState().sidebarHidden).toBe(false);
  });

  it('前に開いていたパネル (localStorage) も、開いている部屋として知らせる', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([{ id: 1, roomId: 'r9', roomName: '前の部屋', x: 0, y: 0, width: 400, height: 400 }]));
    renderMulti();
    expect(useMultiTalkStore.getState().openRoomIds).toEqual(['r9']);
  });
});

/**
 * #503 パネルの見出しが 2 段で、部屋の名前が 2 回出ていた (帯 + 中の見出し)。
 * ★ 帯はドラッグのつかみなので消せない (中身は iframe)。名前だけ外し、最小化したときだけ出す
 */
describe('MultiTalk — パネルの帯 (#503)', () => {
  function openOne() {
    const r = renderMulti();
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    return r;
  }

  it('★★ 普通のパネルでは、帯に名前を出さない (名前は中の見出しだけ)', () => {
    const { container } = openOne();
    expect(container.querySelector('.multi-panel-title')).toBeNull();
    expect(container.querySelector('.multi-panel-grip')).not.toBeNull();
  });

  it('★ 帯に触れたら名前が出る / 読み上げ用の名前がある', () => {
    const { container } = openOne();
    const bar = container.querySelector('.multi-panel-header')!;
    expect(bar.getAttribute('title')).toBe('営業');
    expect(bar.getAttribute('aria-label')).toBe('営業');
  });

  it('★★★ 最小化すると本当に帯だけの高さになる (最小の高さ 300px に引き戻されていた)', () => {
    const { container } = openOne();
    fireEvent.click(screen.getByTitle('最小化'));
    const wrap = container.querySelector('.multi-panel')!.parentElement as HTMLElement;
    expect(wrap.style.height).toBe('20px');
    // ★ react-rnd は minHeight を CSS の min-height にする。高さだけ 20 にしても min-height 300 で引き戻されていた
    expect(parseInt(wrap.style.minHeight || '0', 10)).toBeLessThanOrEqual(20);
  });

  it('★★ 最小化すると帯に名前が出て、普通サイズに戻すと消える', () => {
    const { container } = openOne();
    fireEvent.click(screen.getByTitle('最小化'));
    expect(container.querySelector('.multi-panel-title')?.textContent).toBe('営業');
    fireEvent.click(screen.getByTitle('元に戻す'));
    expect(container.querySelector('.multi-panel-title')).toBeNull();
  });
});

/**
 * #504 最小化・最大化は押し直して戻す / 帯のダブルクリック / 「普通サイズ」ボタンは無くす
 * ★ 「普通サイズ」は決まった大きさにするだけで、整列で並べた大きさが失われていた。戻す先は直前の状態
 */
describe('MultiTalk — 元に戻す (#504)', () => {
  const start = { id: 1, roomId: 'r1', roomName: '営業', x: 10, y: 20, width: 400, height: 500 };
  const saved = () => JSON.parse(localStorage.getItem('multiTalkPanels:me')!)[0];
  const geom = () => { const p = saved(); return { x: p.x, y: p.y, width: p.width, height: p.height }; };
  const startGeom = { x: 10, y: 20, width: 400, height: 500 };
  function renderOne() {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([start]));
    return renderMulti();
  }

  it('★ 「普通サイズ」ボタンは無い', () => {
    renderOne();
    expect(screen.queryByTitle('普通サイズ')).toBeNull();
  });

  it('★★ 最小化 → もう一度押すと、直前の位置と大きさに戻る', () => {
    renderOne();
    fireEvent.click(screen.getByTitle('最小化'));
    expect(saved().minimized).toBe(true);
    fireEvent.click(screen.getByTitle('元に戻す'));
    expect(saved().minimized).toBeFalsy();
    expect(geom()).toEqual(startGeom);
  });

  it('★★ 最大化 → もう一度押すと、直前の位置と大きさに戻る', () => {
    renderOne();
    fireEvent.click(screen.getByTitle('最大化'));
    expect(saved().maximized).toBe(true);
    fireEvent.click(screen.getByTitle('元に戻す'));
    expect(saved().maximized).toBeFalsy();
    expect(geom()).toEqual(startGeom);
  });

  // ★ 2026-10-27 小野さん判断: 最大化はボタンに任せ、帯のダブルクリックは読みやすい大きさ (幅 480・高さは置き場の半分) にする
  it('★ 帯のダブルクリックで、読みやすい大きさにする (最大化しない)', () => {
    const { container } = renderOne();
    fireEvent.doubleClick(container.querySelector('.multi-panel-header')!);
    expect(saved().maximized).toBeFalsy();
    expect(saved().minimized).toBeFalsy();
    expect(geom().width).toBeLessThanOrEqual(480);
  });

  it('★ 最小化中に帯をダブルクリックすると元に戻す', () => {
    const { container } = renderOne();
    fireEvent.click(screen.getByTitle('最小化'));
    fireEvent.doubleClick(container.querySelector('.multi-panel-header')!);
    expect(saved().minimized).toBeFalsy();
    expect(geom()).toEqual(startGeom);
  });

  it('★ 最大化中に最小化して戻すと、最大化に戻る (最小化する直前の状態)。そこからもう一度で最初へ', () => {
    renderOne();
    fireEvent.click(screen.getByTitle('最大化'));
    const maxGeom = geom();
    fireEvent.click(screen.getByTitle('最小化'));
    fireEvent.click(screen.getAllByTitle('元に戻す')[0]);   // 最小化を戻すボタン (左)
    expect(saved().minimized).toBeFalsy();
    expect(saved().maximized).toBe(true);
    expect(geom()).toEqual(maxGeom);
    fireEvent.click(screen.getByTitle('元に戻す'));
    expect(geom()).toEqual(startGeom);
  });

  it('★ ボタンのダブルクリックは帯へ伝わらない (最大化が勝手に切り替わらない)', () => {
    renderOne();
    fireEvent.doubleClick(screen.getByTitle('閉じる'));
    expect(saved().maximized).toBeFalsy();
  });

  it('帯を 1 回クリックしただけでは最小化は解けない (つかみなので)', () => {
    const { container } = renderOne();
    fireEvent.click(screen.getByTitle('最小化'));
    fireEvent.click(container.querySelector('.multi-panel-header')!);
    expect(saved().minimized).toBe(true);
  });
});

/**
 * #507 ツールバーの「すべて最下部へ」: 開いている全パネル (iframe) へ一度に一番下へ合わせる合図を送る
 */
describe('MultiTalk — すべて最下部へ (#507)', () => {
  it('★★ 開いている全パネルの中の画面へ scroll:bottom (instant) を送る', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([
      { id: 1, roomId: 'r1', roomName: '営業', x: 0, y: 0, width: 400, height: 400 },
      { id: 2, roomId: 'r2', roomName: '整備', x: 400, y: 0, width: 400, height: 400, minimized: true },
    ]));
    const { container } = renderMulti();
    const got: unknown[] = [];
    container.querySelectorAll('iframe').forEach(f => {
      f.contentWindow!.addEventListener('scroll:bottom', (e) => got.push((e as CustomEvent).detail));
    });
    fireEvent.click(screen.getByTitle('すべて最下部へ'));
    expect(got).toEqual([{ instant: true }, { instant: true }]);
  });

  it('パネルが無くても押せる (何も起きない)', () => {
    renderMulti();
    expect(() => fireEvent.click(screen.getByTitle('すべて最下部へ'))).not.toThrow();
  });
});

/**
 * ★ 2026-10-09 利用者の報告: 整列した上に新しいトークを開き、そのまま閉じると、残りのパネルの間に隙間ができた。
 *   閉じるボタンは帯 (ドラッグのつかみ) の中にあり、押して離すだけで「ドラッグして離した」扱いになって、
 *   下のパネルの上 → 差し込み + 3 枚分の並べ直し → その直後に閉じて 2 枚 = 3 枚分の隙間が残っていた
 */
describe('MultiTalk — 閉じる・クリックでは並べ直さない', () => {
  const tiled = [
    { id: 1, roomId: 'r1', roomName: '営業', x: 0, y: 0, width: 600, height: 800 },
    { id: 2, roomId: 'r2', roomName: '整備', x: 600, y: 0, width: 600, height: 800 },
    // 整列せずに開いた新しいパネル (営業の上に重なっている)
    { id: 3, roomId: 'r3', roomName: '新しい', x: 20, y: 20, width: 500, height: 700 },
  ];
  const saved = () => JSON.parse(localStorage.getItem('multiTalkPanels:me') || '[]') as Array<{ id: number; x: number; y: number; width: number; height: number }>;
  const geomOf = (id: number) => { const p = saved().find((x) => x.id === id)!; return { x: p.x, y: p.y, width: p.width, height: p.height }; };
  const panelOf = (container: HTMLElement, title: string) => container.querySelector(`iframe[title="${title}"]`)!.closest('.multi-panel') as HTMLElement;

  beforeEach(() => localStorage.setItem('multiTalkPanels:me', JSON.stringify(tiled)));

  it('★★ 閉じるボタンを押して離しても、残りのパネルは動かない', () => {
    const { container } = renderMulti();
    const close = panelOf(container, '新しい').querySelector('.multi-panel-close')!;
    fireEvent.mouseDown(close, { clientX: 100, clientY: 100 });
    fireEvent.mouseUp(close, { clientX: 100, clientY: 100 });
    fireEvent.click(close);
    expect(saved().map((p) => p.id)).toEqual([1, 2]);
    expect(geomOf(1)).toEqual({ x: 0, y: 0, width: 600, height: 800 });
    expect(geomOf(2)).toEqual({ x: 600, y: 0, width: 600, height: 800 });
  });

  it('★ 帯をクリックしただけ (動かさない) でも、差し込み・並べ直しをしない', () => {
    const { container } = renderMulti();
    const bar = panelOf(container, '新しい').querySelector('.multi-panel-header')!;
    fireEvent.mouseDown(bar, { clientX: 100, clientY: 100 });
    fireEvent.mouseUp(bar, { clientX: 100, clientY: 100 });
    expect(saved().map((p) => p.id)).toEqual([1, 2, 3]);
    expect(geomOf(1)).toEqual({ x: 0, y: 0, width: 600, height: 800 });
    expect(geomOf(3)).toEqual({ x: 20, y: 20, width: 500, height: 700 });
  });

  it('★ 本当に動かして別のパネルの上で離したら、今までどおり差し込む (10-06 の機能を壊さない)', () => {
    const { container } = renderMulti();
    const bar = panelOf(container, '新しい').querySelector('.multi-panel-header')!;
    fireEvent.mouseDown(bar, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: 400, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: 700, clientY: 100 });
    fireEvent.mouseUp(document, { clientX: 700, clientY: 100 });
    // 整備 (600〜1200) の左半分で離した → 整備の前へ
    expect(saved().map((p) => p.id)).toEqual([1, 3, 2]);
  });
});

/**
 * ★ 12-22 タスク 173 (小野さん): 整列した後はパネルが置き場を埋めるので、動かしただけで毎回並べ直していた。
 *   ツールバーに「自由」を足し、自由のときは別のパネルの上で離しても差し込まず、離した所へ置く
 */
describe('MultiTalk — 自由に置く (タスク 173)', () => {
  const tiled = [
    { id: 1, roomId: 'r1', roomName: '営業', x: 0, y: 0, width: 600, height: 800 },
    { id: 2, roomId: 'r2', roomName: '整備', x: 600, y: 0, width: 600, height: 800 },
    // ★ 動かす役。jsdom では置き場の大きさが 0 で位置が 0 に寄せられるので、x が 0 のパネルを動かすと
    //   「動かしていない (クリック)」扱いになり、確かめにならない (上の 10-06 の試しと同じ置き方)
    { id: 3, roomId: 'r3', roomName: '新しい', x: 20, y: 20, width: 500, height: 700 },
  ];
  const saved = () => JSON.parse(localStorage.getItem('multiTalkPanels:me') || '[]') as Array<{ id: number; x: number; y: number; width: number; height: number }>;
  const geomOf = (id: number) => { const p = saved().find((x) => x.id === id)!; return { x: p.x, y: p.y, width: p.width, height: p.height }; };
  const panelOf = (container: HTMLElement, title: string) => container.querySelector(`iframe[title="${title}"]`)!.closest('.multi-panel') as HTMLElement;
  const dragBar = (container: HTMLElement, title: string, toX: number) => {
    const bar = panelOf(container, title).querySelector('.multi-panel-header')!;
    fireEvent.mouseDown(bar, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: (100 + toX) / 2, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: toX, clientY: 100 });
    fireEvent.mouseUp(document, { clientX: toX, clientY: 100 });
  };

  beforeEach(() => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify(tiled));
    localStorage.removeItem('multiTalkLayout');
  });

  it('★ ツールバーに「自由に置く」がある。押すと選んだ印が付き、覚える', () => {
    renderMulti();
    const free = screen.getByTitle('自由に置く');
    expect(free.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTitle('タイル整列').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(free);
    expect(free.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTitle('タイル整列').getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('multiTalkLayout')).toBe('free');
  });

  it('★ 「自由に置く」を押しただけでは、パネルは動かない (並べ直さない)', () => {
    renderMulti();
    fireEvent.click(screen.getByTitle('自由に置く'));
    expect(geomOf(1)).toEqual({ x: 0, y: 0, width: 600, height: 800 });
    expect(geomOf(2)).toEqual({ x: 600, y: 0, width: 600, height: 800 });
  });

  it('★★ 自由のときは、別のパネルの上で離しても差し込まず、並びも残りのパネルもそのまま', () => {
    localStorage.setItem('multiTalkLayout', 'free');
    const { container } = renderMulti();
    // 整備 (600〜1200) の左半分で離す。タイルなら整備の前へ差し込み [1, 3, 2] になり、全部が並べ直される
    dragBar(container, '新しい', 700);
    expect(saved().map((p) => p.id)).toEqual([1, 2, 3]);
    expect(geomOf(1)).toEqual({ x: 0, y: 0, width: 600, height: 800 });
    expect(geomOf(2)).toEqual({ x: 600, y: 0, width: 600, height: 800 });
    // 動かしたパネルの大きさも変えない (並べ直していない)。★ 位置は jsdom では置き場の大きさが 0 なので確かめられない (bounds="parent")
    expect(geomOf(3).width).toBe(500);
    expect(geomOf(3).height).toBe(700);
  });

  it('★ 自由のときは、差し込みの線も出さない', () => {
    localStorage.setItem('multiTalkLayout', 'free');
    const { container } = renderMulti();
    const bar = panelOf(container, '新しい').querySelector('.multi-panel-header')!;
    fireEvent.mouseDown(bar, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: 400, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: 700, clientY: 100 });
    expect(container.querySelector('.multi-insert-line')).toBeNull();
    fireEvent.mouseUp(document, { clientX: 700, clientY: 100 });
  });

  it('★ 自由からタイルに戻すと、選んだ印と覚えた値もタイルに戻る (差し込みは上の「10-06 の機能を壊さない」で確かめている)', () => {
    localStorage.setItem('multiTalkLayout', 'free');
    renderMulti();
    expect(screen.getByTitle('自由に置く').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTitle('タイル整列'));
    expect(localStorage.getItem('multiTalkLayout')).toBe('tile');
    expect(screen.getByTitle('自由に置く').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTitle('タイル整列').getAttribute('aria-pressed')).toBe('true');
  });

  it('★★ PWA の起動で、自由なら並べ直さない。置き場の外に出たパネルだけ内側へ寄せる (つかめなくならないよう)', () => {
    vi.useFakeTimers();
    try {
      window.matchMedia = ((q: string) => ({ matches: q.includes('standalone'), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as never;
      window.resizeTo = (() => {}) as never;
      localStorage.setItem('multiTalkLayout', 'free');
      localStorage.setItem('multiTalkPanels:me', JSON.stringify([
        { id: 1, roomId: 'r1', roomName: '営業', x: 10, y: 10, width: 300, height: 300 },
        // 前の大きな窓で置いた所。今の置き場 (1000×700) の外に出ている
        { id: 2, roomId: 'r2', roomName: '整備', x: 1500, y: 900, width: 400, height: 400 },
      ]));
      const { container } = renderMulti();
      const area = container.querySelector('.multi-panels') as HTMLElement;
      Object.defineProperty(area, 'clientWidth', { configurable: true, value: 1000 });
      Object.defineProperty(area, 'clientHeight', { configurable: true, value: 700 });
      act(() => { vi.advanceTimersByTime(400); });
      expect(geomOf(1)).toEqual({ x: 10, y: 10, width: 300, height: 300 });   // 収まっている方は動かない
      expect(geomOf(2)).toEqual({ x: 600, y: 300, width: 400, height: 400 });  // 外の方は内側へ寄るだけ (大きさはそのまま)
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 横並びを選んでいるときは、横並びに選んだ印', () => {
    localStorage.setItem('multiTalkLayout', 'columns');
    renderMulti();
    expect(screen.getByTitle('横並び整列').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTitle('タイル整列').getAttribute('aria-pressed')).toBe('false');
  });
});

/**
 * ★ #535 パネルは開いたときの部屋の名前を覚えていて、改名しても最小化した帯 (と title) が古い名前のままだった
 */
describe('MultiTalk — 部屋の改名をパネルの名前に反映', () => {
  it('★ 一覧の部屋の名前が変わったら、パネルの名前も変わる', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([
      { id: 1, roomId: 'r1', roomName: '古い名前', x: 0, y: 0, width: 400, height: 400, minimized: true },
    ]));
    useRoomStore.setState({ rooms: [{ id: 'r1', type: 'group', name: '新しい名前' }] as never });
    const { container } = renderMulti();
    expect(container.querySelector('.multi-panel-title')?.textContent).toBe('新しい名前');
    expect(JSON.parse(localStorage.getItem('multiTalkPanels:me')!)[0].roomName).toBe('新しい名前');
  });

  it('1 対 1 (名前の無い部屋) の名前は変えない', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([
      { id: 1, roomId: 'd1', roomName: '田中', x: 0, y: 0, width: 400, height: 400, minimized: true },
    ]));
    useRoomStore.setState({ rooms: [{ id: 'd1', type: 'direct', name: null }] as never });
    const { container } = renderMulti();
    expect(container.querySelector('.multi-panel-title')?.textContent).toBe('田中');
  });
});

/**
 * ★ 有効なパネルは最前面に出す (2026-10-25 小野さん)。
 *   パネルの中身は iframe なので、中を押しても親の onMouseDown は呼ばれず、有効にも前面にもならなかった
 */
describe('MultiTalk — 有効なパネルを最前面に', () => {
  const twoPanels = () => localStorage.setItem('multiTalkPanels:me', JSON.stringify([
    { id: 1, roomId: 'r1', roomName: '営業', x: 0, y: 0, width: 400, height: 400 },
    { id: 2, roomId: 'r2', roomName: '整備', x: 100, y: 0, width: 400, height: 400 },
  ]));
  const zOf = (el: Element) => (el.parentElement as HTMLElement).style.zIndex;

  it('★★ パネルの中 (iframe) を押すと、そのパネルが有効になり最前面に出る', () => {
    twoPanels();
    const { container } = renderMulti();
    const frames = container.querySelectorAll('iframe');
    fireEvent.load(frames[1]);
    act(() => { frames[1].contentWindow!.dispatchEvent(new Event('pointerdown')); });
    const panels = container.querySelectorAll('.multi-panel');
    expect(panels[1].classList.contains('active')).toBe(true);
    expect(zOf(panels[1])).toBe('10');
    expect(zOf(panels[0])).toBe('1');

    fireEvent.load(frames[0]);
    act(() => { frames[0].contentWindow!.dispatchEvent(new Event('pointerdown')); });
    expect(panels[0].classList.contains('active')).toBe(true);
    expect(zOf(panels[0])).toBe('10');
    expect(zOf(panels[1])).toBe('1');
  });

  it('★ 左の一覧で開いている部屋を押すと、そのパネルが最前面に出る', () => {
    const { container } = renderMulti();
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r2', name: '整備' }); });
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    const panels = container.querySelectorAll('.multi-panel');
    expect(panels[0].classList.contains('active')).toBe(true);
    expect(zOf(panels[0])).toBe('10');
    expect(zOf(panels[1])).toBe('1');
  });
});

describe('MultiTalk — パネルの中が別のサイトへ移ったとき', () => {
  it('★ 中の window に触れられなくても (別オリジン)、読み込みで投げない', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([
      { id: 1, roomId: 'r1', roomName: '営業', x: 0, y: 0, width: 400, height: 400 },
    ]));
    const { container } = renderMulti();
    const frame = container.querySelector('iframe')!;
    const w = frame.contentWindow!;
    const orig = w.addEventListener;
    w.addEventListener = () => { throw new DOMException('Blocked a frame', 'SecurityError'); };
    const errors: unknown[] = [];
    const onErr = (e: ErrorEvent) => { errors.push(e.error); e.preventDefault(); };
    window.addEventListener('error', onErr);
    fireEvent.load(frame);
    window.removeEventListener('error', onErr);
    w.addEventListener = orig;
    expect(errors).toEqual([]);
  });
});

/**
 * ★ 2026-10-27 小野さん判断 (承認 8): パネルは端末に 1 つの置き場で覚えていて、同じ PC で別の人が入ると前の人のパネルが開き、
 *   入れない部屋のパネルはエラーを出し続けた。人ごとに覚え、入れない部屋 (一覧に無い部屋) のパネルは閉じる
 */
describe('MultiTalk — 人ごとに覚える・入れない部屋は閉じる', () => {
  const panel = (roomId: string, id = 1) => ({ id, roomId, roomName: roomId, x: 0, y: 0, width: 400, height: 400 });

  it('★★ 別の人のパネルは開かない', () => {
    localStorage.setItem('multiTalkPanels:other', JSON.stringify([panel('r1')]));
    const { container } = renderMulti();
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(0);
  });

  it('★ 前の置き場 (人の区別なし) は、最初に開いた人へ 1 度だけ移して消す', () => {
    localStorage.setItem('multiTalkPanels', JSON.stringify([panel('r1')]));
    const { container } = renderMulti();
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(1);
    expect(localStorage.getItem('multiTalkPanels')).toBeNull();
    expect(JSON.parse(localStorage.getItem('multiTalkPanels:me')!)).toHaveLength(1);
  });

  it('★★ 部屋の一覧に無い部屋 (外された・入っていない) のパネルは閉じる', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([panel('r1', 1), panel('gone', 2)]));
    useRoomStore.setState({ rooms: [{ id: 'r1', type: 'group', name: 'r1' }] } as never);
    const { container } = renderMulti();
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(1);
    expect(useMultiTalkStore.getState().openRoomIds).toEqual(['r1']);
  });

  it('部屋の一覧がまだ空 (読み込み前・失敗) なら閉じない', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([panel('r1')]));
    const { container } = renderMulti();
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(1);
  });

  it('★ 開いている間に部屋から外されたら、そのパネルを閉じる', () => {
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([panel('r1', 1), panel('r2', 2)]));
    useRoomStore.setState({ rooms: [{ id: 'r1', type: 'group', name: 'r1' }, { id: 'r2', type: 'group', name: 'r2' }] } as never);
    const { container } = renderMulti();
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(2);
    act(() => { useRoomStore.setState({ rooms: [{ id: 'r1', type: 'group', name: 'r1' }] } as never); });
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(1);
  });
});

/**
 * docs/16 §5.1 (11-27 利用者の決定) マルチトークの右の帯にタスク一覧
 */
describe('MultiTalk — タスクの帯 (docs/16 §5.1)', () => {
  it('★ ツールバーの「タスク」で右の帯を出す / 隠す', async () => {
    const { container } = renderMulti();
    expect(container.querySelector('.multi-tasks')).toBeNull();
    fireEvent.click(screen.getByTitle('タスクを出す'));
    expect(useMultiTalkStore.getState().tasksOpen).toBe(true);
    expect(await screen.findByText('ビルドしてよいか')).toBeTruthy();
    expect(container.querySelector('.multi-tasks')).not.toBeNull();
    fireEvent.click(screen.getByTitle('タスクを隠す'));
    expect(container.querySelector('.multi-tasks')).toBeNull();
  });

  it('★ 帯の幅は覚えている幅', async () => {
    useMultiTalkStore.setState({ tasksOpen: true, tasksWidth: 420 });
    const { container } = renderMulti();
    await screen.findByText('ビルドしてよいか');
    expect((container.querySelector('.multi-tasks') as HTMLElement).style.width).toBe('420px');
  });

  it('★★ 帯の「元の会話」は、その部屋をパネルで開き、その発言へ飛ぶ', async () => {
    useMultiTalkStore.setState({ tasksOpen: true });
    const { container } = renderMulti();
    fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('/rooms/r1?embed=true&msg=m1');
    expect(useMultiTalkStore.getState().openRoomIds).toEqual(['r1']);
  });

  // ★ 11-27 16:11 利用者: 開いているパネルは前に出るだけで、元の発言へ移らなかった (最初の作りは「前に出すだけ」)
  it('★★ もう開いている部屋なら、パネルは増やさず、そのパネルの中で元の発言へ移る (message:scroll-to)', async () => {
    useMultiTalkStore.setState({ tasksOpen: true });
    const { container } = renderMulti();
    act(() => { useMultiTalkStore.getState().requestOpen({ id: 'r1', name: '営業' }); });
    const got: unknown[] = [];
    container.querySelector('iframe')!.contentWindow!.addEventListener('message:scroll-to', (e) => got.push((e as CustomEvent).detail));
    fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
    expect(container.querySelectorAll('.multi-panel')).toHaveLength(1);
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('/rooms/r1?embed=true');
    expect(got).toEqual([{ id: 'm1' }]);
  });

  it('★ 最小化しているパネルなら、元に戻してから移る', async () => {
    useMultiTalkStore.setState({ tasksOpen: true });
    localStorage.setItem('multiTalkPanels:me', JSON.stringify([{ id: 1, roomId: 'r1', roomName: '営業', x: 0, y: 0, width: 400, height: 400 }]));
    const { container } = renderMulti();
    fireEvent.click(container.querySelector('.multi-panel-btn')!);   // 最小化
    expect(screen.getByTitle('元に戻す')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
    expect(screen.queryByTitle('元に戻す')).toBeNull();
  });

  it('★ 飛ぶ先の発言は覚えない (開き直したときに毎回飛ばない)', async () => {
    useMultiTalkStore.setState({ tasksOpen: true });
    renderMulti();
    fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
    const saved = JSON.parse(localStorage.getItem('multiTalkPanels:me') || '[]');
    expect(saved[0].roomId).toBe('r1');
    expect(saved[0].msgId).toBeUndefined();
  });
});
