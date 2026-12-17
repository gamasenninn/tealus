/**
 * タスク 171: 読み上げの一時停止 / 続き (小野さん 12-17 22:40)。
 *
 * マルチトークの各パネルは別のページ (iframe) なので、A のパネルで一時停止 → B を聞く → A で「続き」ができる。
 * ★ 一時停止中も浮いているボタンは出たまま。止めた所から続ける。
 * ★ 一時停止中に同じページで別の音が始まったら、止めていた読み上げは捨てる (後が勝つの決まりのまま)。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import TtsStopButton from '../src/components/common/TtsStopButton';
import { playTtsSrc, pauseCurrentTts, resumeCurrentTts, stopCurrentTts, ttsGeneration } from '../src/services/ttsAudioPlayer';
import { useTtsStore } from '../src/stores/ttsStore';
import { notifyAudioStarted, VOICE_STARTED, VOICE_STOP_CONTINUOUS } from '../src/utils/audioExclusive';

class FakeAudio {
  static last: FakeAudio | null = null;
  paused = false;
  currentTime = 0;
  volume = 1;
  listeners: Record<string, Array<(e: Event) => void>> = {};
  play = vi.fn(() => { this.paused = false; return Promise.resolve(); });
  pause = vi.fn(() => { this.paused = true; });
  addEventListener = vi.fn((t: string, h: (e: Event) => void) => { (this.listeners[t] ||= []).push(h); });
  removeEventListener = vi.fn((t: string, h: (e: Event) => void) => { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== h); });
  fire(t: string) { for (const h of [...(this.listeners[t] || [])]) h(new Event(t)); }
  src: string;
  constructor(src: string) { this.src = src; FakeAudio.last = this; }
}

const state = () => useTtsStore.getState();

describe('読み上げの一時停止 / 続き (タスク 171)', () => {
  beforeEach(() => {
    FakeAudio.last = null;
    vi.stubGlobal('Audio', FakeAudio);
  });
  afterEach(() => {
    cleanup();
    stopCurrentTts();
    vi.unstubAllGlobals();
  });

  it('一時停止で audio を止め、状態は「一時停止中」(ボタンは出たまま)', () => {
    playTtsSrc('blob:a');
    const audio = FakeAudio.last!;
    pauseCurrentTts();
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.currentTime).toBe(0); // 位置は動かさない (止める と違って 0 に戻さない) — FakeAudio の初期値のまま
    expect(state().isPlaying).toBe(true);
    expect(state().paused).toBe(true);
  });

  it('一時停止で位置を 0 に戻さない (止めた所から続ける)', () => {
    playTtsSrc('blob:a');
    const audio = FakeAudio.last!;
    audio.currentTime = 12.5;
    pauseCurrentTts();
    expect(audio.currentTime).toBe(12.5);
  });

  it('続きで play を呼び、状態は再生中に戻る・開始の合図を出し直す', () => {
    playTtsSrc('blob:a');
    const audio = FakeAudio.last!;
    pauseCurrentTts();
    const heard: string[] = [];
    const rec = (e: Event) => heard.push((e as CustomEvent<{ messageId?: string }>).detail?.messageId || '');
    window.addEventListener(VOICE_STARTED, rec);
    try {
      audio.play.mockClear();
      resumeCurrentTts();
    } finally { window.removeEventListener(VOICE_STARTED, rec); }
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(state().paused).toBe(false);
    expect(state().isPlaying).toBe(true);
    expect(heard.some((id) => id.startsWith('tts:'))).toBe(true);
  });

  it('続きの合図で自分を止めない (自分の合図は無視)', () => {
    playTtsSrc('blob:a');
    const audio = FakeAudio.last!;
    pauseCurrentTts();
    audio.pause.mockClear();
    resumeCurrentTts();
    expect(audio.pause).not.toHaveBeenCalled();
    expect(state().isPlaying).toBe(true);
  });

  it('一時停止中に「止める」で全部消える', () => {
    playTtsSrc('blob:a');
    pauseCurrentTts();
    const g = ttsGeneration();
    stopCurrentTts();
    expect(state().isPlaying).toBe(false);
    expect(state().paused).toBe(false);
    expect(ttsGeneration()).toBe(g + 1);
  });

  it('★ 一時停止中に同じページで別の音が始まったら、止めていた読み上げは捨てる', () => {
    playTtsSrc('blob:a');
    pauseCurrentTts();
    notifyAudioStarted('voice-msg:1');
    expect(state().isPlaying).toBe(false);
    expect(state().paused).toBe(false);
    // 捨てた後は「続き」を押しても何も鳴らない
    const audio = FakeAudio.last!;
    audio.play.mockClear();
    resumeCurrentTts();
    expect(audio.play).not.toHaveBeenCalled();
  });

  it('一時停止中に error で終わってもボタンが残らない', () => {
    playTtsSrc('blob:a');
    const audio = FakeAudio.last!;
    pauseCurrentTts();
    audio.fire('error');
    expect(state().isPlaying).toBe(false);
    expect(state().paused).toBe(false);
  });

  it('読み終わり (ended) で一時停止の印も消える', () => {
    playTtsSrc('blob:a');
    const audio = FakeAudio.last!;
    pauseCurrentTts();
    resumeCurrentTts();
    audio.fire('ended');
    expect(state().isPlaying).toBe(false);
    expect(state().paused).toBe(false);
  });

  it('何も鳴っていなければ一時停止・続きは何もしない', () => {
    pauseCurrentTts();
    resumeCurrentTts();
    expect(state().isPlaying).toBe(false);
    expect(state().paused).toBe(false);
  });

  it('新しい読み上げが始まったら一時停止の印は消える', () => {
    playTtsSrc('blob:a');
    pauseCurrentTts();
    playTtsSrc('blob:b');
    expect(state().paused).toBe(false);
    expect(state().isPlaying).toBe(true);
  });

  describe('浮いているボタン', () => {
    it('再生中は「一時停止」と「止める」の 2 つ', () => {
      playTtsSrc('blob:a');
      render(<TtsStopButton />);
      expect(screen.getByLabelText('読み上げを一時停止')).toBeTruthy();
      expect(screen.getByLabelText('AI 音声応答を停止')).toBeTruthy();
      expect(screen.getByText('一時停止')).toBeTruthy();
    });

    it('一時停止を押すと「続き」に変わり、もう一度押すと続きを読む', () => {
      playTtsSrc('blob:a');
      const audio = FakeAudio.last!;
      render(<TtsStopButton />);
      fireEvent.click(screen.getByLabelText('読み上げを一時停止'));
      expect(audio.pause).toHaveBeenCalled();
      expect(screen.getByText('続き')).toBeTruthy();
      expect(screen.getByLabelText('読み上げの続き')).toBeTruthy();
      audio.play.mockClear();
      fireEvent.click(screen.getByLabelText('読み上げの続き'));
      expect(audio.play).toHaveBeenCalledTimes(1);
      expect(screen.getByText('一時停止')).toBeTruthy();
    });

    it('一時停止を押したら画面の点灯を離す合図を出す (続きで取り直す)', () => {
      playTtsSrc('blob:a');
      render(<TtsStopButton />);
      let n = 0;
      const h = () => { n += 1; };
      window.addEventListener(VOICE_STOP_CONTINUOUS, h);
      try { fireEvent.click(screen.getByLabelText('読み上げを一時停止')); } finally { window.removeEventListener(VOICE_STOP_CONTINUOUS, h); }
      expect(n).toBe(1);
    });

    it('一時停止中に別の音が始まったらボタンは消える', () => {
      playTtsSrc('blob:a');
      render(<TtsStopButton />);
      fireEvent.click(screen.getByLabelText('読み上げを一時停止'));
      act(() => { notifyAudioStarted('voice-msg:2'); });
      expect(screen.queryByLabelText('読み上げの続き')).toBeNull();
      expect(screen.queryByLabelText('AI 音声応答を停止')).toBeNull();
    });
  });
});
