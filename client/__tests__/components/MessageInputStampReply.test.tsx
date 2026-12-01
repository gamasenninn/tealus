/**
 * 返信中にスタンプを送ると、返信先を付けて送る (リファクタリングループ 36、12-01)
 *
 * ★ sendStamp は reply_to を送らずに返信の帯だけを消していた。返信のつもりで押したスタンプが、
 *   ただのスタンプとして出ていた (サーバの口は reply_to を受け取れる)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';

const request = vi.fn();
vi.mock('../../src/services/api', () => ({ api: {
  getCcProjects: vi.fn().mockResolvedValue({ projects: [] }),
  getPromptHistory: vi.fn().mockResolvedValue({ items: [], target_counts: {} }),
  getMessages: vi.fn().mockResolvedValue({ messages: [] }),
  request: (...a: unknown[]) => request(...a),
} }));
vi.mock('../../src/components/stamp/StampPicker', () => ({
  default: ({ onSelect }: { onSelect: (s: { id: string }) => void }) => (
    <button data-testid="stamp-stub" onClick={() => onSelect({ id: 'stamp-1' })}>スタンプ</button>
  ),
}));
vi.mock('../../src/services/socket', () => ({ getSocket: () => ({ emit: vi.fn() }) }));
vi.mock('../../src/stores/agentStore', () => ({
  useAgentStore: () => ({ assistantUserId: null, assistantName: null, fetchIdentity: vi.fn() }),
}));
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u1', role: 'user' } }) }));

import MessageInput from '../../src/components/chat/MessageInput';
import { useMessageStore } from '../../src/stores/messageStore';

const pickStamp = (container: HTMLElement) => {
  fireEvent.click(container.querySelector('.message-input-stamp')!);
  fireEvent.click(container.querySelector('[data-testid="stamp-stub"]')!);
};

describe('MessageInput — スタンプの返信', () => {
  beforeEach(() => {
    request.mockReset().mockResolvedValue({});
    useMessageStore.setState({ replyTo: null, pendingAgentMessage: null, fetchMessages: vi.fn().mockResolvedValue(undefined) } as never);
  });

  it('★ 返信中なら reply_to を付けて送り、送れたら返信の帯を消す', async () => {
    useMessageStore.setState({ replyTo: { id: 'm-9', sender_display_name: 'A', content: '元', type: 'text' } } as never);
    const { container } = render(<MessageInput roomId="r1" />);
    pickStamp(container);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('POST', '/rooms/r1/messages', { content: 'stamp-1', type: 'stamp', reply_to: 'm-9' });
    await waitFor(() => expect(useMessageStore.getState().replyTo).toBeNull());
  });

  it('返信中でなければ reply_to は null', async () => {
    const { container } = render(<MessageInput roomId="r1" />);
    pickStamp(container);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('POST', '/rooms/r1/messages', { content: 'stamp-1', type: 'stamp', reply_to: null });
  });

  it('★ 送っている間に別の投稿へ返信を付け替えたら、新しい帯は消さない', async () => {
    let finish: (v: unknown) => void = () => {};
    request.mockImplementation(() => new Promise((r) => { finish = r; }));
    useMessageStore.setState({ replyTo: { id: 'm-9', sender_display_name: 'A', content: '元', type: 'text' } } as never);
    const { container } = render(<MessageInput roomId="r1" />);
    pickStamp(container);
    await waitFor(() => expect(request).toHaveBeenCalled());
    useMessageStore.setState({ replyTo: { id: 'm-10', sender_display_name: 'B', content: '次', type: 'text' } } as never);
    finish({});
    await new Promise((r) => setTimeout(r, 0));
    expect(request).toHaveBeenCalledWith('POST', '/rooms/r1/messages', { content: 'stamp-1', type: 'stamp', reply_to: 'm-9' });
    expect(useMessageStore.getState().replyTo).toEqual(expect.objectContaining({ id: 'm-10' }));
  });

  it('★ 送れなかったら返信の帯は残す (送り直せる)', async () => {
    request.mockRejectedValue(new Error('落ちた'));
    useMessageStore.setState({ replyTo: { id: 'm-9', sender_display_name: 'A', content: '元', type: 'text' } } as never);
    const { container } = render(<MessageInput roomId="r1" />);
    pickStamp(container);
    await waitFor(() => expect(request).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(useMessageStore.getState().replyTo).toEqual(expect.objectContaining({ id: 'm-9' }));
  });
});
