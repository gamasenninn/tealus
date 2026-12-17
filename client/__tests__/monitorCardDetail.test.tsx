/**
 * docs/19 §4.5 カードの詳細 — 純粋な部分 (今日の部屋の上位と残り・今日の声の行を状態ごとに・タスクの期限順・部屋で絞る)
 */
import { describe, it, expect } from 'vitest';
import { topRooms, voiceRowsByState, tasksByDue, ROOMS_CARD_MAX } from '../src/components/monitor/cardsLogic';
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
