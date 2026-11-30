/**
 * 音声の音量 (プロフィールで決める voiceVolume) の読み方 — リファクタリングループ 23 (12-01)
 *
 * ★ 7 か所で localStorage を読み直していて、範囲に収めるのは 3 か所だけだった。収める側も NaN は通した
 *   (Math.min(1, NaN) は NaN)。保存値が壊れていると audio.volume = NaN で再生が投げた
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readVoiceVolume, readVoiceVolumePercent, writeVoiceVolumePercent, VOICE_VOLUME_KEY } from '../../src/utils/voiceVolume';

beforeEach(() => { localStorage.clear(); });

describe('readVoiceVolume', () => {
  it('無ければ 80%', () => {
    expect(readVoiceVolumePercent()).toBe(80);
    expect(readVoiceVolume()).toBe(0.8);
  });

  it('保存した値を使う', () => {
    localStorage.setItem(VOICE_VOLUME_KEY, '35');
    expect(readVoiceVolumePercent()).toBe(35);
    expect(readVoiceVolume()).toBe(0.35);
  });

  it('★ 壊れた値は 80%・範囲の外は 0〜100 に収める (NaN を返さない)', () => {
    for (const [stored, pct] of [['abc', 80], ['', 80], ['150', 100], ['-5', 0], ['0', 0]] as const) {
      localStorage.setItem(VOICE_VOLUME_KEY, stored);
      expect([stored, readVoiceVolumePercent()]).toEqual([stored, pct]);
      expect(Number.isFinite(readVoiceVolume())).toBe(true);
    }
  });

  it('小数は切り捨て (以前と同じ parseInt)', () => {
    localStorage.setItem(VOICE_VOLUME_KEY, '80.5');
    expect(readVoiceVolumePercent()).toBe(80);
  });

  it('★ localStorage が使えない環境でも投げない (読めば 80、書いても落ちない)', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    expect(readVoiceVolumePercent()).toBe(80);
    expect(() => writeVoiceVolumePercent(50)).not.toThrow();
    get.mockRestore(); set.mockRestore();
  });
});
