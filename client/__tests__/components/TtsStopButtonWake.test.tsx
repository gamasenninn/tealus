/**
 * 改善ループ 143: 読み上げを「音声を止める」で止めたら、画面の点灯 (voice:stop-continuous) も離す。
 * ★ 録音・通話・会話モードが掴んでいる間は離さない (その人たちの点灯)
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import TtsStopButton from '../../src/components/common/TtsStopButton';
import { useTtsStore } from '../../src/stores/ttsStore';
import { VOICE_STOP_CONTINUOUS, holdAudio, releaseAudio } from '../../src/utils/audioExclusive';

function countStops(run: () => void): number {
  let n = 0;
  const h = () => { n += 1; };
  window.addEventListener(VOICE_STOP_CONTINUOUS, h);
  try { run(); } finally { window.removeEventListener(VOICE_STOP_CONTINUOUS, h); }
  return n;
}

describe('音声を止めるボタンと画面の点灯 (改善ループ 143)', () => {
  afterEach(() => { cleanup(); releaseAudio('call'); useTtsStore.getState().setPlaying(false); });

  it('★ 手で止めたら点灯を離す合図を出す', () => {
    useTtsStore.getState().setPlaying(true);
    render(<TtsStopButton />);
    expect(countStops(() => fireEvent.click(screen.getByLabelText('AI 音声応答を停止')))).toBe(1);
  });

  it('★ 通話などが音を掴んでいる間は離さない', () => {
    holdAudio('call');
    const n0 = 0;
    useTtsStore.getState().setPlaying(true);
    render(<TtsStopButton />);
    expect(countStops(() => fireEvent.click(screen.getByLabelText('AI 音声応答を停止')))).toBe(n0);
  });
});
