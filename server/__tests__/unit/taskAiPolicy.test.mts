/**
 * AI がタスクに触れてよい範囲 (docs/16 §4.2・§4.3・§7.1)。リファクタリングループ 1 (11-30) で、
 * bot の POST / PATCH に散っていた条件を 1 か所にまとめた。
 */
import { aiRefusal, aiNeedsCurrent, AI_NO_HOLD, AI_NO_SHARE, AI_NO_STATUS, AI_NO_MOVE_SHARED } from '../../src/services/taskAiPolicy.mts';

const cur = (o: Partial<{ section: string; shared: boolean; room_id: string | null }> = {}) =>
  ({ section: 'do', shared: false, room_id: 'r1', ...o });

describe('aiNeedsCurrent', () => {
  test('区分か部屋を変えるときだけ今の状態を引く', () => {
    expect(aiNeedsCurrent({ section: 'do' })).toBe(true);
    expect(aiNeedsCurrent({ room_id: null })).toBe(true);
    expect(aiNeedsCurrent({ note: 'x' })).toBe(false);
  });
});

describe('aiRefusal', () => {
  test('ふつうの直しは通す', () => {
    expect(aiRefusal({ title: 'x', section: 'do' }, cur())).toBeNull();
    expect(aiRefusal({ ai_suggests_done: true }, cur())).toBeNull();
  });

  test('状態は変えない (PATCH)', () => {
    expect(aiRefusal({ status: 'done' }, cur())).toBe(AI_NO_STATUS);
  });

  test('共有の印は付けない・外さない', () => {
    expect(aiRefusal({ shared: true }, cur())).toBe(AI_NO_SHARE);
    expect(aiRefusal({ shared: false }, null)).toBe(AI_NO_SHARE);
  });

  test('保留に入れない・保留のものの区分を変えない', () => {
    expect(aiRefusal({ section: 'held' }, null)).toBe(AI_NO_HOLD);
    expect(aiRefusal({ section: 'do' }, cur({ section: 'held' }))).toBe(AI_NO_HOLD);
    expect(aiRefusal({ note: 'x' }, cur({ section: 'held' }))).toBeNull();
  });

  test('共有中のタスクの部屋は変えない (外すのも)。同じ部屋なら通す', () => {
    expect(aiRefusal({ room_id: 'r2' }, cur({ shared: true }))).toBe(AI_NO_MOVE_SHARED);
    expect(aiRefusal({ room_id: null }, cur({ shared: true }))).toBe(AI_NO_MOVE_SHARED);
    expect(aiRefusal({ room_id: '' }, cur({ shared: true }))).toBe(AI_NO_MOVE_SHARED);
    expect(aiRefusal({ room_id: 'r1' }, cur({ shared: true }))).toBeNull();
    expect(aiRefusal({ room_id: 'R1' }, cur({ shared: true }))).toBeNull();
    expect(aiRefusal({ room_id: 'r2' }, cur())).toBeNull();
  });

  test('cur が無い (足すとき・見つからない) なら今の状態に頼る決まりは見ない', () => {
    expect(aiRefusal({ room_id: 'r2', section: 'do' }, null)).toBeNull();
  });
});
