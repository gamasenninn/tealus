/**
 * タスクを直すときに一緒に変わる欄 (リファクタリングループ 14、11-30)。updateTask の中にあった分かれ道を DB なしで固定する
 */
import { deriveTaskUpdate } from '../../src/services/taskUpdateRules.mts';

const cur = (o: Partial<{ status: string; section: string; room_id: string | null; shared: boolean }> = {}) =>
  ({ status: 'open', section: 'do', room_id: 'r1', shared: false, ...o });
const cols = (u: ReturnType<typeof deriveTaskUpdate>) => Object.fromEntries(u.values.map((v) => [v.col, v.value]));

describe('deriveTaskUpdate', () => {
  test('何も変えなければ空 (updateTask はそのまま返す)', () => {
    expect(deriveTaskUpdate(cur(), {}, 'u')).toEqual({ values: [], raw: [] });
  });

  test('題は前後の空白を落とす・元の投稿は重複を落とす', () => {
    const u = deriveTaskUpdate(cur(), { title: ' 見積り ', source_message_ids: ['a', 'a', 'b'] }, 'u');
    expect(cols(u)).toEqual({ title: '見積り', source_message_ids: ['a', 'b'] });
  });

  test('済みにすると時刻と人を入れ、AI の印を下ろす', () => {
    const u = deriveTaskUpdate(cur(), { status: 'done' }, 'actor');
    expect(cols(u)).toEqual({ status: 'done', done_by: 'actor', ai_suggests_done: false });
    expect(u.raw).toEqual(['done_at = now()']);
  });

  test('済みにする直しで AI の印を渡していれば、それを使う (下ろさない)', () => {
    const u = deriveTaskUpdate(cur(), { status: 'done', ai_suggests_done: true }, 'actor');
    expect(u.values.filter((v) => v.col === 'ai_suggests_done').map((v) => v.value)).toEqual([true]);
  });

  test('済みのまま済みにしても時刻は変えない。済みから戻すと消す', () => {
    expect(deriveTaskUpdate(cur({ status: 'done' }), { status: 'done' }, 'a').raw).toEqual([]);
    expect(deriveTaskUpdate(cur({ status: 'done' }), { status: 'open' }, 'a').raw).toEqual(['done_at = NULL', 'done_by = NULL']);
  });

  test('保留に入れると時刻、出すと消す。保留のまま直しても変えない。済みのものを保留にしても時刻は入る', () => {
    expect(deriveTaskUpdate(cur(), { section: 'held' }, 'a').raw).toEqual(['held_at = now()']);
    expect(deriveTaskUpdate(cur({ section: 'held' }), { section: 'do' }, 'a').raw).toEqual(['held_at = NULL']);
    expect(deriveTaskUpdate(cur({ section: 'held' }), { note: 'x' }, 'a').raw).toEqual([]);
    expect(deriveTaskUpdate(cur({ status: 'done' }), { section: 'held' }, 'a').raw).toEqual(['held_at = now()']);
  });

  test('部屋を外すと共有も外す・印だけ残った部屋なしのタスクに部屋を付けても共有しない・印を明示すればそれ', () => {
    expect(cols(deriveTaskUpdate(cur({ shared: true }), { room_id: null }, 'a'))).toEqual({ room_id: null, shared: false });
    expect(cols(deriveTaskUpdate(cur({ shared: true, room_id: null }), { room_id: 'r2' }, 'a'))).toEqual({ room_id: 'r2', shared: false });
    expect(cols(deriveTaskUpdate(cur({ shared: true }), { room_id: 'r2' }, 'a'))).toEqual({ room_id: 'r2' });
    expect(cols(deriveTaskUpdate(cur({ shared: true }), { room_id: 'r2', shared: true }, 'a'))).toEqual({ room_id: 'r2', shared: true });
  });

  test('期限は ::date、元の投稿は ::uuid[] を付ける', () => {
    const u = deriveTaskUpdate(cur(), { due_date: '2026-12-01', source_message_ids: ['a'] }, 'a');
    expect(u.values.find((v) => v.col === 'due_date')?.cast).toBe('::date');
    expect(u.values.find((v) => v.col === 'source_message_ids')?.cast).toBe('::uuid[]');
  });
});
