import { describe, it, expect } from 'vitest';
import { roomDisplayName, filterRoomsByName } from '../../src/utils/roomName';

// リファクタリングループ 7 (11-30): 9 か所の写しを 1 つに
describe('roomDisplayName', () => {
  it('グループは部屋の名前', () => {
    expect(roomDisplayName({ type: 'group', name: '班', partner_display_name: 'x' })).toBe('班');
  });
  it('名前の空のグループは fallback (以前は undefined を返す画面があり、検索で落ちた)', () => {
    expect(roomDisplayName({ type: 'group', name: null }, 'トーク')).toBe('トーク');
    expect(roomDisplayName({ type: 'group', name: '' }, '')).toBe('');
  });
  it('1 対 1 は相手の名前。無ければ部屋の名前、それも無ければ fallback', () => {
    expect(roomDisplayName({ type: 'direct', name: null, partner_display_name: '鈴木' })).toBe('鈴木');
    expect(roomDisplayName({ type: 'direct', name: '名付き', partner_display_name: '鈴木' })).toBe('鈴木');
    expect(roomDisplayName({ type: 'direct', name: null, partner_display_name: null }, '1 対 1')).toBe('1 対 1');
  });
  it('種類が分からなければ名前 → 相手 → fallback', () => {
    expect(roomDisplayName({ name: 'A', partner_display_name: 'B' })).toBe('A');
    expect(roomDisplayName({ partner_display_name: 'B' })).toBe('B');
    expect(roomDisplayName({})).toBe('DM');
  });
});

describe('filterRoomsByName', () => {
  const rooms = [
    { id: 1, type: 'group', name: '営業' },
    { id: 2, type: 'direct', name: null, partner_display_name: 'Suzuki' },
    { id: 3, type: 'group', name: null },
  ];
  it('空・空白だけなら全部', () => {
    expect(filterRoomsByName(rooms, '  ')).toHaveLength(3);
  });
  it('前後の空白を無視・大文字小文字を区別しない・名前の無いグループで落ちない', () => {
    expect(filterRoomsByName(rooms, ' suz ').map((r) => r.id)).toEqual([2]);
    expect(filterRoomsByName(rooms, '営').map((r) => r.id)).toEqual([1]);
  });
});

describe('filterRoomsByName の呼び方', () => {
  it('fallback を渡すと、画面に出している呼び方でも探せる (共有の受け口の「トーク」)', () => {
    const rooms = [{ type: 'direct', name: null, partner_display_name: null }];
    expect(filterRoomsByName(rooms, 'トーク', 'トーク')).toHaveLength(1);
    expect(filterRoomsByName(rooms, 'トーク')).toHaveLength(0);
  });
});
