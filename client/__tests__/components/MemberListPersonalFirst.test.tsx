import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

/**
 * #591 プロフィールの「ひとこと」(status_message) をメンバー一覧に出す。
 * ★ 以前は書けるのに、自分の編集欄以外のどこにも出ていなかった (本番で 3 人が書いていた)
 */
const members = [
  { user_id: 'u1', display_name: '甲野', role: 'admin', status_message: null },
  { user_id: 'u2', display_name: '乙山', role: 'member', status_message: '外回り中' },
  { user_id: 'u3', display_name: '丙川', role: 'member', status_message: '  ' },
];
vi.mock('../../src/stores/authStore', () => {
  const state = () => ({ user: { id: 'u1', role: 'user' } });
  const useAuthStore = (sel?: (s: ReturnType<typeof state>) => unknown) => (sel ? sel(state()) : state());
  return { useAuthStore };
});
vi.mock('../../src/stores/roomStore', () => {
  const state = () => ({ currentRoom: { id: 'r1', type: 'group', name: '部屋' }, members, selectRoom: vi.fn() });
  const useRoomStore = (sel?: (s: ReturnType<typeof state>) => unknown) => (sel ? sel(state()) : state());
  return { useRoomStore };
});
vi.mock('../../src/stores/confirmStore', () => ({ useConfirm: () => vi.fn() }));
vi.mock('../../src/services/api', () => ({ api: {} }));
vi.mock('../../src/components/chat/RoomSettings', () => ({ default: (p: { personalOnly?: boolean; hidePersonal?: boolean }) => <div data-testid={p.personalOnly ? 'personal' : p.hidePersonal ? 'rest' : 'all'} /> }));

import MemberList from '../../src/components/chat/MemberList';

/**
 * 改善ループ 148 (11-30 承認 5): グループでは個人設定 (このルームの通知など) をメンバー一覧より上に出し、下の設定からは外す
 */
describe('個人設定の位置 (改善ループ 148)', () => {
  it('★ 個人設定がメンバー一覧より前、下の設定は個人設定なし', () => {
    const { container } = render(<MemoryRouter><MemberList roomId="r1" onClose={() => {}} /></MemoryRouter>);
    const order = [...container.querySelectorAll('[data-testid], h3')].map((e) => (e as HTMLElement).dataset.testid ?? e.textContent);
    expect(order.indexOf('personal')).toBeLessThan(order.indexOf('メンバー一覧'));
    expect(order).toContain('rest');
    expect(order).not.toContain('all');
  });
});
