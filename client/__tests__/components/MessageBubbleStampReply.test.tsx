/**
 * 返信のスタンプは、吹き出しに引用元を出す (リファクタリングループ 36、12-01)
 * ★ 吹き出しは stamp のとき引用元を出していなかった (送る側も reply_to を送っていなかったので表に出なかった)
 */
import { render } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/services/api', () => ({ api: { request: vi.fn(), get: vi.fn() } }));

import MessageBubble from '../../src/components/chat/MessageBubble';
import type { Message } from '../../src/types';

const base = {
  id: 'm1', room_id: 'R1', sender_id: 'u1', is_deleted: false,
  created_at: '2026-12-01T01:00:00.000Z', updated_at: '2026-12-01T01:00:00.000Z',
  sender_display_name: '送り手', sender_avatar_url: null,
  type: 'stamp', content: 's1',
  stamp: { id: 's1', file_path: 'stamps/x/0.png', label: 'よろしく', pack_name: '束' },
};

const renderBubble = (message: Partial<Message>) => render(
  <MemoryRouter initialEntries={['/rooms/R1']}>
    <Routes><Route path="/rooms/:roomId" element={<MessageBubble message={{ ...base, ...message } as unknown as Message} isOwn={false} />} /></Routes>
  </MemoryRouter>,
);

describe('MessageBubble — スタンプの返信', () => {
  it('★ 引用元があれば、スタンプの上に出す', () => {
    const { container } = renderBubble({
      reply_to: 'm0',
      reply_to_message: { id: 'm0', content: '元の投稿', type: 'text', sender_id: 'u2', sender_display_name: '元の人', is_deleted: false } as never,
    });
    expect(container.querySelector('.bubble-reply-content')?.textContent).toBe('元の投稿');
    expect(container.querySelector('.bubble-reply-sender')?.textContent).toBe('元の人');
    expect(container.querySelector('img')).not.toBeNull();
  });

  it('引用元が無ければ、今までどおりスタンプだけ', () => {
    const { container } = renderBubble({ reply_to: null });
    expect(container.querySelector('.bubble-reply-content')).toBeNull();
  });
});
