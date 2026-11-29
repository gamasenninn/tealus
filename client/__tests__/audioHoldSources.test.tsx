/**
 * 改善ループ 140: 鳴っているもの・鳴り始めるものが重なる穴
 * ★ 掴んでいるものが 2 つあると (通話中に録音)、片方を離すと全部離れた (掴みが 1 つしか持てなかった)
 * ★ 止めるボタンを押しても、取りに行っている途中の読み上げは戻ってから鳴った (世代で見分ける)
 * ★ ブラウザ読み上げは「同時に 1 つだけ」の合図に入っていなかった
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { holdAudio, releaseAudio, isAudioHeld, notifyAudioStarted, VOICE_STARTED } from '../src/utils/audioExclusive';
import { stopCurrentTts, ttsGeneration } from '../src/services/ttsAudioPlayer';

describe('掴みは複数持てる (改善ループ 140)', () => {
  beforeEach(() => { releaseAudio('call'); releaseAudio('rec'); });

  it('★★ 通話中に録音して終えても、通話の掴みは残る', () => {
    holdAudio('call');
    holdAudio('rec');
    releaseAudio('rec');
    expect(isAudioHeld()).toBe(true);
    releaseAudio('call');
    expect(isAudioHeld()).toBe(false);
  });

  it('掴んでいない名前で離しても何も変わらない', () => {
    holdAudio('call');
    releaseAudio('other');
    expect(isAudioHeld()).toBe(true);
  });
});

describe('止めるボタンと取りに行っている途中の読み上げ (改善ループ 140)', () => {
  it('★ 止めると世代が進む (取りに行く前に覚えた世代と違えば鳴らさない)', () => {
    const g = ttsGeneration();
    stopCurrentTts();
    expect(ttsGeneration()).not.toBe(g);
  });
});

describe('ブラウザ読み上げも合図に入る (改善ループ 140)', () => {
  it('★ 読み上げを始めたら合図を出し、ほかが始まったら止まる', async () => {
    const cancel = vi.fn();
    const speak = vi.fn();
    Object.defineProperty(window, 'speechSynthesis', { value: { cancel, speak, getVoices: () => [] }, configurable: true });
    (globalThis as unknown as { SpeechSynthesisUtterance: unknown }).SpeechSynthesisUtterance = class { onend = null; onerror = null; text: string; constructor(text: string) { this.text = text; } };
    vi.resetModules();
    const { speakNow } = await import('../src/services/browserTts');
    const started: string[] = [];
    const rec = (e: Event) => started.push((e as CustomEvent<{ messageId: string }>).detail.messageId);
    window.addEventListener(VOICE_STARTED, rec);
    speakNow('こんにちは');
    expect(speak).toHaveBeenCalled();
    expect(started).toContain('tts-browser');
    const before = cancel.mock.calls.length;
    const { notifyAudioStarted: notify2 } = await import('../src/utils/audioExclusive');
    notify2('voice-1');
    expect(cancel.mock.calls.length).toBeGreaterThan(before);
    window.removeEventListener(VOICE_STARTED, rec);
    void notifyAudioStarted;
  });
});
