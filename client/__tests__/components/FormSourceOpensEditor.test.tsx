/**
 * 12-12 小野さん: フォームの問いの「✎ 開く」(utils/formSource の合図) で、その投稿の吹き出しが
 * いまの編集画面を、その秒から開く。編集画面そのものは差し替えて、渡る値だけを見る。
 */
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import type { Message } from '../../src/types';

vi.mock('../../src/services/api', () => ({ api: { request: vi.fn(), get: vi.fn() } }));
vi.mock('../../src/stores/confirmStore', () => ({ useConfirm: () => vi.fn(), notify: vi.fn() }));
vi.mock('../../src/components/chat/VoiceEditModal', () => ({
  default: (p: { messageId: string; initialSeekSec?: number | null }) => (
    <div data-testid="editor">{`${p.messageId}@${p.initialSeekSec ?? 'none'}`}</div>
  ),
}));

import VoiceBubble from '../../src/components/chat/VoiceBubble';
import MessageBubble from '../../src/components/chat/MessageBubble';
import { requestOpenSource } from '../../src/utils/formSource';
import { useRoomStore } from '../../src/stores/roomStore';

describe('フォームの「開く」で編集画面を開く', () => {
  it('音声メッセージ: その秒を渡して開く。ほかの投稿宛では開かない', () => {
    const message = { id: 'v1', room_id: 'r1', type: 'voice', content: '' } as unknown as Message;
    render(
      <VoiceBubble
        message={message}
        media={[{ id: 'a1', file_path: '/media/a.webm' } as never]}
        transcription={{ status: 'done', raw_text: 'x', formatted_text: 'x', version: 1 }}
        isOwn={false}
        canEditTranscription
      />,
    );
    act(() => requestOpenSource({ messageId: 'other', at: 5 }));
    expect(screen.queryByTestId('editor')).toBeNull();
    act(() => requestOpenSource({ messageId: 'v1', at: 109 }));
    expect(screen.getByTestId('editor').textContent).toBe('v1@109');
  });

  it('改善ループ 163: 直せない人には編集画面を開かず、投稿へ動かす合図だけ出す', () => {
    const message = { id: 'v2', room_id: 'r1', type: 'voice', content: '' } as unknown as Message;
    const seen = vi.fn();
    const h = (e: Event) => seen((e as CustomEvent).detail);
    window.addEventListener('message:scroll-to', h);
    render(
      <VoiceBubble
        message={message}
        media={[{ id: 'a1', file_path: '/media/a.webm' } as never]}
        transcription={{ status: 'done', raw_text: 'x', formatted_text: 'x', version: 1 }}
        isOwn={false}
        canEditTranscription={false}
      />,
    );
    act(() => requestOpenSource({ messageId: 'v2', at: 5 }));
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(seen).toHaveBeenCalledWith({ id: 'v2' });
    window.removeEventListener('message:scroll-to', h);
  });

  it('添付音声つきの投稿 (通話履歴): その秒を渡して連続編集の画面を開く', () => {
    const message = {
      id: 'c1', room_id: 'R1', sender_id: 'bot', is_deleted: false, type: 'text', content: '通話 [1:49] 正能さん',
      created_at: '2026-12-12T04:00:00.000Z', updated_at: '2026-12-12T04:00:00.000Z',
      sender_display_name: '通話', sender_avatar_url: null,
      media: [{ id: 'm1', file_path: 'calls/c1.m4a', mime_type: 'audio/mp4' }],
    } as unknown as Message;
    // 通話履歴の投稿は機械の名義 = 部屋の設定によらず直せる (本体と同じ)
    useRoomStore.setState({ members: [{ user_id: 'bot', is_bot: true }] as never });
    render(
      <MemoryRouter initialEntries={['/rooms/R1']}>
        <Routes><Route path="/rooms/:roomId" element={<MessageBubble message={message} isOwn={false} />} /></Routes>
      </MemoryRouter>,
    );
    act(() => requestOpenSource({ messageId: 'c1', at: 109 }));
    expect(screen.getByTestId('editor').textContent).toBe('c1@109');
  });
});
