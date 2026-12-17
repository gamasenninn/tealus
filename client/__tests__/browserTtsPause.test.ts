/**
 * タスク 171: ブラウザの声の一時停止 / 続き (できる範囲で)。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { speakNow, pause, resume, cancel } from '../src/services/browserTts';
import { useTtsStore } from '../src/stores/ttsStore';
import { notifyAudioStarted } from '../src/utils/audioExclusive';

describe('ブラウザの声の一時停止 / 続き (タスク 171)', () => {
  const synth = { speak: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), getVoices: () => [], speaking: false, pending: false, onvoiceschanged: null };
  beforeEach(() => {
    for (const k of ['speak', 'cancel', 'pause', 'resume'] as const) synth[k].mockClear();
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', class { text: string; constructor(t: string) { this.text = t; } });
  });
  afterEach(() => { cancel(); vi.unstubAllGlobals(); });

  it('一時停止 → 続き で speechSynthesis の pause / resume を呼び、印が変わる', () => {
    speakNow('こんにちは');
    expect(pause()).toBe(true);
    expect(synth.pause).toHaveBeenCalledTimes(1);
    expect(useTtsStore.getState().paused).toBe(true);
    expect(useTtsStore.getState().isPlaying).toBe(true);
    expect(resume()).toBe(true);
    expect(synth.resume).toHaveBeenCalledTimes(1);
    expect(useTtsStore.getState().paused).toBe(false);
  });

  it('一時停止中に止めると、先に resume してから cancel (次の読み上げが止まったままにならない)', () => {
    speakNow('こんにちは');
    pause();
    cancel();
    expect(synth.resume).toHaveBeenCalled();
    expect(synth.cancel).toHaveBeenCalled();
    expect(synth.resume.mock.invocationCallOrder[0]).toBeLessThan(synth.cancel.mock.invocationCallOrder.at(-1)!);
    expect(useTtsStore.getState().isPlaying).toBe(false);
    expect(useTtsStore.getState().paused).toBe(false);
  });

  it('一時停止中に別の音が始まったら捨てる', () => {
    speakNow('こんにちは');
    pause();
    notifyAudioStarted('voice-msg:9');
    expect(useTtsStore.getState().isPlaying).toBe(false);
    expect(resume()).toBe(false);
  });

  it('何も読んでいなければ何もしない', () => {
    expect(pause()).toBe(false);
    expect(resume()).toBe(false);
    expect(synth.pause).not.toHaveBeenCalled();
  });
});
