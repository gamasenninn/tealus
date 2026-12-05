/** タスク一覧を部屋のアプリとして開くときの、部屋の決め方 (docs/16 §5.2) */
import { describe, it, expect } from 'vitest';
import { roomFromParam, sourceUrlForParent } from '../../src/utils/taskRoomParam';

describe('sourceUrlForParent (改善ループ 148)', () => {
  it('ふつうの部屋の画面の中では、その発言の位置で部屋を開く URL', () => {
    expect(sourceUrlForParent('r1', 'm1', '')).toBe('/rooms/r1?msg=m1');
  });

  it('★ 外側がマルチトークのパネル (?embed=true) なら、パネルの形のまま開く', () => {
    expect(sourceUrlForParent('r1', 'm1', '?embed=true')).toBe('/rooms/r1?msg=m1&embed=true');
  });
});

describe('roomFromParam', () => {
  it('room が無ければ絞らない', () => {
    expect(roomFromParam(null, '/rooms/r1')).toBe('');
    expect(roomFromParam('', '/rooms/r1')).toBe('');
  });

  it('ID を書いてあれば、その部屋', () => {
    expect(roomFromParam('r9', '/rooms/r1')).toBe('r9');
  });

  it('★ here は、枠に入れている部屋の画面の道から読む', () => {
    expect(roomFromParam('here', '/rooms/3f65cf98-70e6-4a0d-9292-71af4d8eb98b')).toBe('3f65cf98-70e6-4a0d-9292-71af4d8eb98b');
    expect(roomFromParam('here', '/rooms/r1/extra')).toBe('r1');
  });

  it('★ here でも、外側が部屋の画面でない・読めないときは絞らない (見当で決めない)', () => {
    expect(roomFromParam('here', '')).toBe('');
    expect(roomFromParam('here', '/talk')).toBe('');
    expect(roomFromParam('here', '/tasks')).toBe('');
  });
});
