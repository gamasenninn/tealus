/**
 * docs/19 §4.5 カードの詳細 — 純粋な部分 (今日の部屋の上位と残り・今日の声の行を状態ごとに・タスクの期限順・部屋で絞る)
 */
import { describe, it, expect } from 'vitest';
import { topRooms, voiceRowsByState, tasksByDue, ROOMS_CARD_MAX, postsChart, periodChart } from '../src/components/monitor/cardsLogic';
import { matchesRoom } from '../src/components/monitor/monitorLogic';
import type { MonitorMessage } from '../src/components/monitor/monitorLogic';

const msg = (id: string, over: Partial<MonitorMessage> = {}) => ({
  id, room_id: 'r1', room_name: 'r', sender_id: 'u', type: 'voice', content: null, created_at: '2026-12-17T03:00:00.000Z', ...over,
}) as unknown as MonitorMessage;

describe('topRooms', () => {
  it('カードは上位 6、残りは数だけ (本体は全部を返す)', () => {
    const rooms = Array.from({ length: 9 }, (_, i) => ({ room_id: `r${i}`, name: `部屋${i}`, count: 9 - i }));
    const t = topRooms(rooms);
    expect(ROOMS_CARD_MAX).toBe(6);
    expect(t.shown.map((r) => r.room_id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
    expect(t.rest).toBe(3);
    expect(t.restCount).toBe(3 + 2 + 1);
  });
});

describe('voiceRowsByState', () => {
  it('★ 今日 (日本時間) の声の行だけを、済み・中・失敗・なしに分ける', () => {
    const now = new Date('2026-12-17T05:00:00.000Z');   // 日本時間 14:00
    const rows = [
      msg('a', { transcription: { status: 'done' } as MonitorMessage['transcription'] }),
      msg('b', { transcription: { status: 'transcribing' } as MonitorMessage['transcription'] }),
      msg('c', { transcription: { status: 'error' } as MonitorMessage['transcription'] }),
      msg('d'),
      msg('e', { type: 'text', content: 'x' }),
      msg('f', { created_at: '2026-12-16T14:59:00.000Z' }),   // 日本時間 12-16 23:59 = 昨日
    ];
    const g = voiceRowsByState(rows, now);
    expect(g.done.map((r) => r.id)).toEqual(['a']);
    expect(g.working.map((r) => r.id)).toEqual(['b']);
    expect(g.error.map((r) => r.id)).toEqual(['c']);
    expect(g.none.map((r) => r.id)).toEqual(['d']);
  });
});

describe('tasksByDue', () => {
  it('期限の近い順、期限なしは後ろ。済みは出さない', () => {
    const t = (id: string, due: string | null, status = 'open') => ({ id, due_date: due, status, title: id }) as never;
    expect(tasksByDue([t('a', null), t('b', '2026-12-20'), t('c', '2026-12-18'), t('d', '2026-12-01', 'done')]).map((x: { id: string }) => x.id)).toEqual(['c', 'b', 'a']);
  });
});

describe('matchesRoom', () => {
  it('部屋で絞る (null なら全部)', () => {
    expect(matchesRoom(msg('a'), null)).toBe(true);
    expect(matchesRoom(msg('a'), 'r1')).toBe(true);
    expect(matchesRoom(msg('a'), 'r2')).toBe(false);
  });
});

describe('postsChart (12-17 19:05 今週の投稿の詳細をグラフに)', () => {
  const days = (from: number, n: number, counts: number[]) =>
    Array.from({ length: n }, (_, i) => ({ date: `2026-12-${String(from + i).padStart(2, '0')}`, count: counts[i] ?? 0 }));

  it('棒の高さは最大を 100 とした割合。合計・1 日平均・最大を出し、最後の日が今日', () => {
    const c = postsChart(days(11, 7, [0, 5, 10, 2, 0, 3, 4]));
    expect(c.bars.map((b) => b.pct)).toEqual([0, 50, 100, 20, 0, 30, 40]);
    expect(c.total).toBe(24);
    expect(c.avg).toBe(3.4);
    expect(c.max).toBe(10);
    expect(c.bars.map((b) => b.today)).toEqual([false, false, false, false, false, false, true]);
  });

  it('日付は M/D と曜日 (日本時間の暦。12-13 は日曜)', () => {
    const c = postsChart(days(13, 1, [1]));
    expect(c.bars[0]).toMatchObject({ md: '12/13', dow: '日', weekend: true });
  });

  it('★ 全部 0 でも割り算で壊れない (高さ 0・最大 0)', () => {
    const c = postsChart(days(1, 3, []));
    expect(c.bars.map((b) => b.pct)).toEqual([0, 0, 0]);
    expect(c.max).toBe(0);
    expect(c.avg).toBe(0);
  });

  it('★ 今週 (7 日) は日付を全部書く。今月は 1 日・5 日おき・今日だけ書く (重ならないように)', () => {
    expect(postsChart(days(11, 7, [])).bars.every((b) => b.label)).toBe(true);
    const m = postsChart(days(1, 17, []));
    expect(m.bars.filter((b) => b.label).map((b) => b.md)).toEqual(['12/1', '12/5', '12/10', '12/15', '12/17']);
  });

  it('★ 今日が 5 日おきの印の隣なら、隣の印は書かない (今日を優先)', () => {
    const m = postsChart(days(1, 16, []));
    expect(m.bars.filter((b) => b.label).map((b) => b.md)).toEqual(['12/1', '12/5', '12/10', '12/16']);
  });

  it('空なら棒は無し', () => {
    expect(postsChart([]).bars).toEqual([]);
  });
});

describe('★ 12-17 19:18 periodChart (3 か月・6 か月は週ごと、1 年は月ごと)', () => {
  const weeks = (n: number) => Array.from({ length: n }, (_, i) => ({ start: new Date(Date.UTC(2026, 8, 21) + i * 7 * 86_400_000).toISOString().slice(0, 10), count: i === 2 ? 30 : 3 }));
  it('週: 棒の高さは最大を 100・最後が今の週・札は「M/D〜M/D」・合計と 1 週平均', () => {
    const c = periodChart(weeks(13), 'week');
    expect(c.bars).toHaveLength(13);
    expect(c.bars[2].pct).toBe(100);
    expect(c.bars[12].current).toBe(true);
    expect(c.bars.filter((b) => b.current)).toHaveLength(1);
    expect(c.bars[0].text).toBe('9/21〜9/27');
    expect(c.bars[12].text).toBe('12/14〜12/20');
    expect(c.total).toBe(30 + 12 * 3);
    expect(c.avg).toBe(Math.round(((30 + 36) / 13) * 10) / 10);
    expect(c.per).toBe('1 週平均');
  });
  it('週: 目盛りは月の最初の週と今の週だけ (重ならない)', () => {
    const c = periodChart(weeks(13), 'week');
    expect(c.bars.filter((b) => b.label).map((b) => b.short)).toEqual(['10/5', '11/2', '12/7', '12/14']);
  });
  it('月: 札は「2026年1月」・目盛りは全部「1月」', () => {
    const months = Array.from({ length: 12 }, (_, i) => ({ start: `2026-${String(i + 1).padStart(2, '0')}-01`, count: i }));
    const c = periodChart(months, 'month');
    expect(c.bars[0].text).toBe('2026年1月');
    expect(c.bars[11].short).toBe('12月');
    expect(c.bars.every((b) => b.label)).toBe(true);
    expect(c.per).toBe('1 か月平均');
    expect(c.bars[11].current).toBe(true);
  });
  it('空なら棒は無し・平均 0', () => {
    const c = periodChart([], 'week');
    expect(c.bars).toEqual([]);
    expect(c.avg).toBe(0);
  });
});
