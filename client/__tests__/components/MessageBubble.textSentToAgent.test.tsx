/**
 * 2026-12-08 小野さん判断: 文字の便から「エージェントに送る」で送ったら、元の便は 1 行に畳み、
 * 送った便は引用の箱の代わりに 1 行だけ出す (同じ文が 3 回見えていた)。元の文がそのまま入っているときだけ
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/api', () => ({ api: { request: vi.fn(), get: vi.fn() } }));

import MessageBubble from '../../src/components/chat/MessageBubble';
import { useMessageStore } from '../../src/stores/messageStore';
import { useAgentStore } from '../../src/stores/agentStore';
import type { Message } from '../../src/types';

const base = {
  room_id: 'R1', sender_id: 'me', is_deleted: false, type: 'text',
  created_at: '2026-12-08T04:37:00.000Z', updated_at: '2026-12-08T04:37:00.000Z',
  sender_display_name: '小野', sender_avatar_url: null,
};
const original = { ...base, id: 't1', content: 'タスクに登録しておこう' } as unknown as Message;
const sent = (content: string) => ({
  ...base, id: 's1', content, reply_to: 't1',
  reply_to_message: { id: 't1', content: 'タスクに登録しておこう', type: 'text', sender_id: 'me', sender_display_name: '小野', is_deleted: false },
}) as unknown as Message;

const renderBubble = (message: Message, searchKeyword?: string) => render(
  <MemoryRouter initialEntries={['/rooms/R1']}>
    <Routes><Route path="/rooms/:roomId" element={<MessageBubble message={message} isOwn searchKeyword={searchKeyword} />} /></Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  useAgentStore.setState({ assistantName: 'アシスタント' } as never);
});

describe('文字の便から「エージェントに送る」', () => {
  it('★ 元の便は 1 行に畳む。押すと広がる', () => {
    useMessageStore.setState({ messages: [original, sent('@cc-hks-portal タスクに登録しておこう')] } as never);
    renderBubble(original);
    expect(screen.queryByText('タスクに登録しておこう')).toBeNull();
    fireEvent.click(screen.getByText(/エージェントに送ったメッセージ/));
    expect(screen.getByText('タスクに登録しておこう')).toBeTruthy();
  });

  it('★ 送った便は引用の箱を出さず、1 行だけ', () => {
    const s = sent('@cc-hks-portal タスクに登録しておこう');
    useMessageStore.setState({ messages: [original, s] } as never);
    const { container } = renderBubble(s);
    expect(container.querySelector('.bubble-reply')).toBeNull();
    expect(screen.getByText(/自分のメッセージから/)).toBeTruthy();
  });

  it('★ 元の文が入っていない返信では、元の便は畳まず、引用の箱もそのまま', () => {
    const s = sent('@cc-tealus これどうなった？');
    useMessageStore.setState({ messages: [original, s] } as never);
    const a = renderBubble(original);
    expect(screen.getByText('タスクに登録しておこう')).toBeTruthy();
    a.unmount();
    const b = renderBubble(s);
    expect(b.container.querySelector('.bubble-reply')).not.toBeNull();
  });

  it('検索で開いているときは畳まない (当たった語を隠さない)', () => {
    useMessageStore.setState({ messages: [original, sent('@cc-hks-portal タスクに登録しておこう')] } as never);
    renderBubble(original, 'タスク');
    expect(screen.queryByText(/エージェントに送ったメッセージ/)).toBeNull();
  });
});
