/**
 * #619 音声・写真の送信に失敗したとき、録音や写真を手元に残して「もう一度送る」を出す
 * ★ 以前は失敗が画面に出るだけで、録音・選んだ写真は消えた (録り直し・選び直し)
 * ★ 送れていたのに返事だけ来なかったときに二重に送らない: もう一度送る前に部屋を読み直す
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getCcProjects: vi.fn().mockResolvedValue({ projects: [] }),
  getPromptHistory: vi.fn().mockResolvedValue({ items: [], target_counts: {} }),
  getMessages: vi.fn(),
  request: vi.fn().mockResolvedValue({}),
  uploadVoice: vi.fn(),
  uploadMedia: vi.fn(),
}));
vi.mock('../../src/services/api', () => ({ api }));
vi.mock('../../src/services/sendRoomMessage', () => ({ sendRoomMessage: vi.fn() }));
vi.mock('../../src/components/chat/VoiceRecorder', () => ({
  default: ({ onSend }: { onSend: (b: Blob, t: string) => void }) => (
    <button data-testid="voice-send-stub" onClick={() => onSend(new Blob(['録音']), 'audio/webm')}>送信</button>
  ),
}));
vi.mock('../../src/services/socket', () => ({ getSocket: () => ({ emit: vi.fn() }) }));
vi.mock('../../src/stores/agentStore', () => ({
  useAgentStore: () => ({ assistantUserId: null, assistantName: null, fetchIdentity: vi.fn() }),
}));
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'me', role: 'user' } }) }));

import MessageInput from '../../src/components/chat/MessageInput';
import { useMessageStore } from '../../src/stores/messageStore';

const msg = (id: string, sender_id: string, type: string) => ({ id, room_id: 'r1', sender_id, type, content: '', created_at: '2026-11-27T00:00:00Z' });
const BEFORE = [msg('a', 'u2', 'text')];

async function recordAndSend() {
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: vi.fn().mockResolvedValue({ getAudioTracks: () => [], getTracks: () => [] }) },
    configurable: true,
  });
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: '音声で送る' })[0]); });
  await act(async () => { fireEvent.click(await screen.findByTestId('voice-send-stub')); });
}

describe('MessageInput — 送れなかった音声・写真をもう一度送る (#619)', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    api.uploadVoice.mockReset(); api.uploadMedia.mockReset();
    api.getMessages.mockReset().mockResolvedValue({ messages: BEFORE, has_more: false });
    useMessageStore.setState({ roomId: 'r1', messages: BEFORE, replyTo: null, pendingAgentMessage: null } as never);
  });

  it('★★ 音声の送信に失敗したら、理由と「もう一度送る」「やめる」を出す (録音は残っている)', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('ネットワークに接続できません'));
    render(<MessageInput roomId="r1" />);
    await recordAndSend();
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'やめる' })).toBeTruthy();
    expect(screen.getByText(/ネットワークに接続できません/)).toBeTruthy();
    expect(screen.getByText(/音声/)).toBeTruthy();
  });

  it('★★ 「もう一度送る」で、同じ録音をもう一度送る。送れたら消える', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('切れました')).mockResolvedValueOnce({});
    render(<MessageInput roomId="r1" />);
    await recordAndSend();
    const first = api.uploadVoice.mock.calls[0][1] as Blob;
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'もう一度送る' })); });
    await waitFor(() => expect(api.uploadVoice).toHaveBeenCalledTimes(2));
    expect(api.uploadVoice.mock.calls[1][1]).toBe(first);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'もう一度送る' })).toBeNull());
  });

  it('★★★ 実は届いていた (読み直すと自分の音声が増えている) なら、もう一度は送らず「送れていました」', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('切れました'));
    render(<MessageInput roomId="r1" />);
    await recordAndSend();
    // ★ 本体は新しい順で返す (店が古い順に並べ直す)
    api.getMessages.mockResolvedValue({ messages: [msg('v1', 'me', 'voice'), ...BEFORE], has_more: false });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'もう一度送る' })); });
    await waitFor(() => expect(screen.getByText(/送れていました/)).toBeTruthy());
    expect(api.uploadVoice).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).toBeNull();
  });

  it('★ 「やめる」で手元の録音を捨てる (送らない)', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('切れました'));
    render(<MessageInput roomId="r1" />);
    await recordAndSend();
    fireEvent.click(await screen.findByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).toBeNull();
    expect(api.uploadVoice).toHaveBeenCalledTimes(1);
  });

  it('★ 返信の宛先も、もう一度送るときに同じものを付ける', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('切れました')).mockResolvedValueOnce({});
    render(<MessageInput roomId="r1" />);
    act(() => { useMessageStore.getState().setReplyTo({ id: 'm9', sender_display_name: 'A', content: 'x' } as never); });
    await recordAndSend();
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'もう一度送る' })); });
    await waitFor(() => expect(api.uploadVoice).toHaveBeenCalledTimes(2));
    expect(api.uploadVoice.mock.calls[0][3]).toBe('m9');
    expect(api.uploadVoice.mock.calls[1][3]).toBe('m9');
    // ★ 改善ループ 139: 送り直しが成功したら、同じ宛先の返信の帯は消す (残すと次の投稿もその返信になる)
    await waitFor(() => expect(useMessageStore.getState().replyTo).toBeNull());
  });

  it('★ 改善ループ 138: 返信なしで送って失敗 → 別の投稿に返信を選んでから「もう一度送る」でも、音声は返信にしない。選んだ返信先も消さない', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('切れました')).mockResolvedValueOnce({});
    render(<MessageInput roomId="r1" />);
    await recordAndSend();
    act(() => { useMessageStore.getState().setReplyTo({ id: 'm7', sender_display_name: 'B', content: 'y' } as never); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'もう一度送る' })); });
    await waitFor(() => expect(api.uploadVoice).toHaveBeenCalledTimes(2));
    expect(api.uploadVoice.mock.calls[1][3]).toBeUndefined();
    expect(useMessageStore.getState().replyTo?.id).toBe('m7');
  });

  it('★ 改善ループ 138: マルチトークのパネルで入力欄を広げたまま失敗したら、「もう一度送る」は広げた入力欄の中に出す (下に隠れない)', async () => {
    api.uploadVoice.mockRejectedValueOnce(new Error('切れました'));
    render(<MessageInput roomId="r1" collapsible />);
    fireEvent.click(document.querySelector('.message-input-bar') as HTMLElement);
    await recordAndSend();
    const retry = await screen.findByRole('button', { name: 'もう一度送る' });
    expect(retry.closest('.message-input-sheet')).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('★ 改善ループ 140: 録音している間は音を掴む (読み上げが録音に入らない)。送ったら離す', async () => {
    const { isAudioHeld } = await import('../../src/utils/audioExclusive');
    api.uploadVoice.mockResolvedValueOnce({});
    render(<MessageInput roomId="r1" />);
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn().mockResolvedValue({ getAudioTracks: () => [], getTracks: () => [] }) },
      configurable: true,
    });
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: '音声で送る' })[0]); });
    expect(isAudioHeld()).toBe(true);
    await act(async () => { fireEvent.click(await screen.findByTestId('voice-send-stub')); });
    await waitFor(() => expect(isAudioHeld()).toBe(false));
  });

  it('★★ 写真の送信に失敗しても同じ: 選んだ写真が残り、「もう一度送る」で同じ写真を送る', async () => {
    api.uploadMedia.mockRejectedValueOnce(new Error('切れました')).mockResolvedValueOnce({});
    const { container } = render(<MessageInput roomId="r1" />);
    const file = new File(['p'], 'photo.jpg', { type: 'image/jpeg' });
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    expect(await screen.findByText(/写真・ファイル 1 件/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'もう一度送る' })); });
    await waitFor(() => expect(api.uploadMedia).toHaveBeenCalledTimes(2));
    expect(api.uploadMedia.mock.calls[1][1]).toEqual([file]);
  });
});
