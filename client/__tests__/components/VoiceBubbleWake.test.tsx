/**
 * 改善ループ 145: 音声メッセージを聞き終わった・鳴らせなかったら、画面の点灯を離す合図 (voice:stop-continuous) を出す。
 * ★ 連続再生が OFF (既定) のとき、以前は合図が出ず、144 で点灯の持ち主を部屋にいる間 1 つにしてから点いたままになった
 */
import { render, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Message } from '../../src/types';

vi.mock('../../src/services/api', () => ({ api: {} }));
vi.mock('../../src/stores/confirmStore', () => ({ useConfirm: () => vi.fn(), notify: vi.fn() }));

import VoiceBubble from '../../src/components/chat/VoiceBubble';
import { holdAudio, releaseAudio } from '../../src/utils/audioExclusive';

const message = { id: 'm1', room_id: 'r1', type: 'voice', content: '' } as unknown as Message;
const renderIt = () => render(
  <VoiceBubble message={message} media={[{ id: 'a1', file_path: '/media/a.webm' } as never]}
    transcription={{ status: 'done', raw_text: 'あ', formatted_text: 'あ', version: 1 }} isOwn={false} canEditTranscription={false} />,
);
function count(name: string, run: () => void | Promise<void>) {
  let n = 0; const h = () => { n += 1; };
  window.addEventListener(name, h);
  return Promise.resolve(run()).then(() => { window.removeEventListener(name, h); return n; });
}

describe('VoiceBubble の点灯の合図 (改善ループ 145)', () => {
  afterEach(() => { cleanup(); localStorage.removeItem('voiceContinuousPlay'); });

  it('★ 連続再生が OFF なら、聞き終わったら離す合図', async () => {
    const { container } = renderIt();
    const audio = container.querySelector('audio')!;
    expect(await count('voice:stop-continuous', () => { fireEvent.ended(audio); })).toBe(1);
  });

  it('連続再生が ON なら次へ回す (離す合図は連続再生の側が決める)', async () => {
    localStorage.setItem('voiceContinuousPlay', 'true');
    const { container } = renderIt();
    const audio = container.querySelector('audio')!;
    expect(await count('voice:stop-continuous', () => { fireEvent.ended(audio); })).toBe(0);
  });

  it('★ 鳴らせなかったら離す合図', async () => {
    const { container } = renderIt();
    const audio = container.querySelector('audio')! as HTMLAudioElement;
    audio.play = vi.fn(() => Promise.reject(new Error('NotAllowedError')));
    const n = await count('voice:stop-continuous', async () => {
      fireEvent.click(container.querySelector('.voice-play-btn')!);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(n).toBe(1);
  });

  it('★ 改善ループ 146: 鳴らす前に止められた (AbortError = すぐ別の音を押した) なら離さない (相手の点灯を消していた)', async () => {
    const { container } = renderIt();
    const audio = container.querySelector('audio')! as HTMLAudioElement;
    audio.play = vi.fn(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    const n = await count('voice:stop-continuous', async () => {
      fireEvent.click(container.querySelector('.voice-play-btn')!);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(n).toBe(0);
  });

  it('★ 改善ループ 146: 通話などが音を掴んでいる間は、聞き終わっても離さない', async () => {
    holdAudio('call');
    try {
      const { container } = renderIt();
      expect(await count('voice:stop-continuous', () => { fireEvent.ended(container.querySelector('audio')!); })).toBe(0);
    } finally { releaseAudio('call'); }
  });
});

// ★ リファクタリングループ 33 (12-01): 「再生中に別の音が始まったら止まる」は subscribeAudioStarted に寄せ、再生中だけ聞く形にした
describe('VoiceBubble — 別の音が始まったら止まる', () => {
  afterEach(() => { cleanup(); });

  it('再生中に別の音声が始まったら止まる・自分の合図では止まらない', async () => {
    const { container } = renderIt();
    const audio = container.querySelector('audio')! as HTMLAudioElement;
    audio.play = vi.fn(() => Promise.resolve());
    audio.pause = vi.fn();
    fireEvent.click(container.querySelector('.voice-play-btn')!);
    await new Promise((r) => setTimeout(r, 0));
    expect(audio.pause).not.toHaveBeenCalled();   // 自分が出した「始めた」では止まらない
    window.dispatchEvent(new CustomEvent('voice:started', { detail: { messageId: 'other' } }));
    expect(audio.pause).toHaveBeenCalledTimes(1);
  });

  it('再生していなければ、別の音声が始まっても何もしない', () => {
    const { container } = renderIt();
    const audio = container.querySelector('audio')! as HTMLAudioElement;
    audio.pause = vi.fn();
    window.dispatchEvent(new CustomEvent('voice:started', { detail: { messageId: 'other' } }));
    expect(audio.pause).not.toHaveBeenCalled();
  });
});
