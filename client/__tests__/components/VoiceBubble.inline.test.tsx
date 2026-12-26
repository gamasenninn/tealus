import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message } from '../../src/types';

/**
 * #700 吹き出しの中で直す (PC だけの試し、docs/tealus_voice_ui_wireframe.md §7.1)。
 * 設定 ON + PC → 吹き出しの中に入力欄 / OFF・PC でない → 今の窓。再文字起こしで済みでなくなったら閉じて文を残す。
 */
const editTranscriptionMock = vi.fn();
vi.mock('../../src/services/api', () => ({
  api: {
    editTranscription: (...a: unknown[]) => editTranscriptionMock(...a),
    getVoiceAddressCandidates: vi.fn().mockResolvedValue({ candidates: [{ text: '山田さん' }, { text: '整備長' }] }),
  },
}));
vi.mock('../../src/stores/confirmStore', () => ({ useConfirm: () => vi.fn().mockResolvedValue(false), notify: vi.fn() }));
const mockMessages = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../../src/stores/messageStore', () => {
  const state = () => ({ messages: mockMessages.list, updateTranscription: vi.fn() });
  const useMessageStore = (sel?: (s: ReturnType<typeof state>) => unknown) => (sel ? sel(state()) : state());
  (useMessageStore as { getState?: () => ReturnType<typeof state> }).getState = () => state();
  return { useMessageStore };
});
vi.mock('../../src/stores/roomStore', () => {
  const state = () => ({ currentRoom: { id: 'r1', allow_member_transcription_edit: true }, members: [] });
  const useRoomStore = (sel?: (s: ReturnType<typeof state>) => unknown) => (sel ? sel(state()) : state());
  return { useRoomStore };
});
vi.mock('../../src/stores/authStore', () => {
  const state = () => ({ user: { id: 'u1' } });
  const useAuthStore = (sel?: (s: ReturnType<typeof state>) => unknown) => (sel ? sel(state()) : state());
  return { useAuthStore };
});
// 窓は描くだけ分かればよい
vi.mock('../../src/components/chat/VoiceEditModal', () => ({ default: () => <div data-testid="voice-edit-modal" /> }));

import VoiceBubble from '../../src/components/chat/VoiceBubble';
import { useInlineEditStore } from '../../src/stores/inlineEditStore';
import { INLINE_EDIT_KEY } from '../../src/utils/inlineEdit';

const msg = (id: string, text: string): Message => ({
  id, room_id: 'r1', sender_id: 'u1', type: 'voice', content: '', is_deleted: false, created_at: '2026-12-26T00:00:00Z',
  media: [{ id: `${id}-m`, file_path: `p/${id}.m4a`, mime_type: 'audio/mp4' }],
  transcription: { status: 'done', formatted_text: text, version: 1 },
} as unknown as Message);

function setPc(pc: boolean) {
  window.matchMedia = ((q: string) => ({ matches: pc && q.includes('pointer: fine'), media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
}

function bubble(m: Message, status: string = 'done') {
  return (
    <VoiceBubble message={m} media={m.media} isOwn canEditTranscription
      transcription={{ ...(m.transcription as object), status } as never} />
  );
}

describe('#700 吹き出しの中で直す', () => {
  beforeEach(() => {
    useInlineEditStore.setState({ drafts: {} });
    editTranscriptionMock.mockReset();
    editTranscriptionMock.mockImplementation(async (_id: string, text: string) => ({ transcription: { formatted_text: text, version: 2 } }));
    mockMessages.list = [msg('a', 'AAA'), msg('b', 'BBB')];
    localStorage.setItem(INLINE_EDIT_KEY, 'true');
    setPc(true);
  });
  afterEach(() => { localStorage.removeItem(INLINE_EDIT_KEY); localStorage.removeItem('inlineEditAddressesOpen'); });

  it('ON の PC: 「編集」で吹き出しの中に入力欄が出て、窓は出ない。再文字起こしは出さない', async () => {
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    const ta = await screen.findByLabelText('文字起こしを直す');
    expect((ta as HTMLTextAreaElement).value).toBe('AAA');
    expect(screen.queryByTestId('voice-edit-modal')).toBeNull();
    expect(screen.queryByText('再文字起こし')).toBeNull();
  });

  it('Esc で保存して閉じる (変えたときだけ保存する)', async () => {
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    const ta = await screen.findByLabelText('文字起こしを直す');
    fireEvent.change(ta, { target: { value: 'AAB' } });
    fireEvent.keyDown(ta, { key: 'Escape' });
    await waitFor(() => expect(editTranscriptionMock).toHaveBeenCalledWith('a', 'AAB'));
    await waitFor(() => expect(screen.queryByLabelText('文字起こしを直す')).toBeNull());
  });

  it('入力欄の中のキーは外へ漏らさない (吹き出しの外枠の操作に効かせない)', async () => {
    const outer = vi.fn();
    render(<div onKeyDown={outer}>{bubble(mockMessages.list[0] as Message)}</div>);
    fireEvent.click(screen.getByText('編集'));
    const ta = await screen.findByLabelText('文字起こしを直す');
    fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true });
    expect(outer).not.toHaveBeenCalled();
  });

  it('OFF なら今の窓', async () => {
    localStorage.setItem(INLINE_EDIT_KEY, 'false');
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    expect(await screen.findByTestId('voice-edit-modal')).toBeTruthy();
    expect(screen.queryByLabelText('文字起こしを直す')).toBeNull();
  });

  it('PC でなければ ON でも今の窓', async () => {
    setPc(false);
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    expect(await screen.findByTestId('voice-edit-modal')).toBeTruthy();
  });

  it('再文字起こしで済みでなくなったら入力欄を閉じて文を残し、済みに戻ったら開き直す', async () => {
    const m = mockMessages.list[0] as Message;
    const { rerender } = render(bubble(m));
    fireEvent.click(screen.getByText('編集'));
    fireEvent.change(await screen.findByLabelText('文字起こしを直す'), { target: { value: 'AAB' } });
    rerender(bubble(m, 'transcribing'));
    expect(screen.queryByLabelText('文字起こしを直す')).toBeNull();
    expect(screen.getByText(/文字起こしをやり直しています/)).toBeTruthy();
    rerender(bubble(m, 'done'));
    expect(((await screen.findByLabelText('文字起こしを直す')) as HTMLTextAreaElement).value).toBe('AAB');
    expect(editTranscriptionMock).not.toHaveBeenCalled();
  });

  it('吹き出しが消えても文は残り、また出たら入力欄が開き直る', async () => {
    const m = mockMessages.list[0] as Message;
    const { unmount } = render(bubble(m));
    fireEvent.click(screen.getByText('編集'));
    fireEvent.change(await screen.findByLabelText('文字起こしを直す'), { target: { value: 'AAB' } });
    unmount();
    render(bubble(m));
    expect(((await screen.findByLabelText('文字起こしを直す')) as HTMLTextAreaElement).value).toBe('AAB');
  });

  it('次 (Alt+→) で保存して隣の便へ', async () => {
    const a = mockMessages.list[0] as Message;
    const b = mockMessages.list[1] as Message;
    render(<>{bubble(a)}{bubble(b)}</>);
    fireEvent.click(screen.getAllByText('編集')[0]);
    const ta = await screen.findByLabelText('文字起こしを直す');
    fireEvent.change(ta, { target: { value: 'AAB' } });
    await act(async () => { fireEvent.keyDown(ta, { key: 'ArrowRight', altKey: true }); });
    await waitFor(() => expect(useInlineEditStore.getState().drafts.r1?.id).toBe('b'));
    expect(editTranscriptionMock).toHaveBeenCalledWith('a', 'AAB');
    expect(((await screen.findByLabelText('文字起こしを直す')) as HTMLTextAreaElement).value).toBe('BBB');
  });

  it('再生ボタンにフォーカスがあってもキーが効く (吹き出しの外枠で受ける)', async () => {
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    const ta = await screen.findByLabelText('文字起こしを直す');
    fireEvent.change(ta, { target: { value: 'AAB' } });
    const play = document.querySelector('.voice-play-btn') as HTMLElement;
    const ev = fireEvent.keyDown(play, { key: 'ArrowLeft', altKey: true });
    expect(ev).toBe(false);   // preventDefault された (ブラウザの「戻る」にならない)
    fireEvent.keyDown(play, { key: 'Escape' });
    await waitFor(() => expect(editTranscriptionMock).toHaveBeenCalledWith('a', 'AAB'));
  });

  it('変えていない直しの吹き出しが消えたら閉じる (見えないまま残さない)', async () => {
    const { unmount } = render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    await screen.findByLabelText('文字起こしを直す');
    unmount();
    await waitFor(() => expect(useInlineEditStore.getState().drafts.r1).toBeUndefined());
  });

  it('打っていなくても、再文字起こしで外れただけなら閉じず、済みに戻ったら開き直す', async () => {
    const m = mockMessages.list[0] as Message;
    const { rerender } = render(bubble(m));
    fireEvent.click(screen.getByText('編集'));
    await screen.findByLabelText('文字起こしを直す');
    mockMessages.list = [{ ...m, transcription: { status: 'transcribing' } } as unknown as Message, mockMessages.list[1]];
    rerender(bubble(m, 'transcribing'));
    await new Promise((r) => setTimeout(r, 10));
    expect(useInlineEditStore.getState().drafts.r1?.id).toBe('a');
    mockMessages.list = [m, mockMessages.list[1]];
    rerender(bubble(m, 'done'));
    expect(await screen.findByLabelText('文字起こしを直す')).toBeTruthy();
  });

  it('宛名の候補は既定で畳み、つまみで開く (開いたかは覚える)', async () => {
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    const toggle = await screen.findByRole('button', { name: '宛名 (2)' });
    expect(screen.queryByText('山田さん')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('山田さん')).toBeTruthy();
    expect(localStorage.getItem('inlineEditAddressesOpen')).toBe('true');
    fireEvent.click(toggle);
    expect(screen.queryByText('山田さん')).toBeNull();
    expect(localStorage.getItem('inlineEditAddressesOpen')).toBe('false');
  });

  it('前に開いていた端末では、最初から宛名が開いている', async () => {
    localStorage.setItem('inlineEditAddressesOpen', 'true');
    render(bubble(mockMessages.list[0] as Message));
    fireEvent.click(screen.getByText('編集'));
    expect(await screen.findByText('山田さん')).toBeTruthy();
  });
});
