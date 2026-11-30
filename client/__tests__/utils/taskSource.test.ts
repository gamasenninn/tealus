import { describe, it, expect } from 'vitest';
import { sourceTarget } from '../../src/utils/taskSource';

// リファクタリングループ 10 (11-30): 自分の一覧と共有されたものの 2 か所の写しを 1 つに
const base = { source_message_ids: ['m1'], room_id: 'r1', room_name: '班' };

describe('sourceTarget', () => {
  it('元の投稿が無ければ出さない', () => {
    expect(sourceTarget({ ...base, source_message_ids: [], source_room_id: 'r2', source_room_name: '別' })).toBeNull();
  });
  it('元の部屋に入っていない (本体が null を返す) なら出さない', () => {
    expect(sourceTarget({ ...base, source_room_id: null, source_room_name: null })).toBeNull();
  });
  it('欄の無い古い本体はタスクの部屋へ', () => {
    expect(sourceTarget(base)).toEqual({ roomId: 'r1', name: '班', msgId: 'm1' });
  });
  it('元の部屋がタスクの部屋と違えば元の部屋の名前', () => {
    expect(sourceTarget({ ...base, source_room_id: 'r2', source_room_name: '別' })).toEqual({ roomId: 'r2', name: '別', msgId: 'm1' });
  });
  it('同じ部屋ならタスクの部屋の名前', () => {
    expect(sourceTarget({ ...base, source_room_id: 'r1', source_room_name: null })).toEqual({ roomId: 'r1', name: '班', msgId: 'm1' });
  });
});
