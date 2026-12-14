/**
 * アプリのアイコンのバッジ (12-13 フォーム 5)
 * ★ 自分の一覧から隠した部屋 (#655) の未読は数えない。以前は一覧からは消えるのにバッジだけ数が残った
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { syncBadgeFromRooms } from '../../src/services/appBadge';

const setAppBadge = vi.fn(() => Promise.resolve());
const clearAppBadge = vi.fn(() => Promise.resolve());
beforeEach(() => {
  setAppBadge.mockClear(); clearAppBadge.mockClear();
  Object.assign(navigator, { setAppBadge, clearAppBadge });
});

describe('syncBadgeFromRooms', () => {
  it('未読を足してバッジにする', () => {
    syncBadgeFromRooms([{ id: 'a', unread_count: 2 }, { id: 'b', unread_count: 3 }] as never);
    expect(setAppBadge).toHaveBeenCalledWith(5);
  });
  it('★ 隠した部屋の未読は数えない', () => {
    syncBadgeFromRooms([{ id: 'a', unread_count: 2 }, { id: 'b', unread_count: 3, is_hidden: true }] as never);
    expect(setAppBadge).toHaveBeenCalledWith(2);
  });
  it('★ 隠した部屋しか未読が無ければバッジを消す', () => {
    syncBadgeFromRooms([{ id: 'b', unread_count: 3, is_hidden: true }] as never);
    expect(clearAppBadge).toHaveBeenCalled();
  });
});
