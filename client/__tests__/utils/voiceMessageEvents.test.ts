/**
 * 音声メッセージ宛の合図 (リファクタリングループ 33、12-01)
 */
import { describe, it, expect, vi } from 'vitest';
import { notifyVoiceMessage, onVoiceMessage, VOICE_ENDED, VOICE_PLAY } from '../../src/utils/audioExclusive';

describe('音声メッセージ宛の合図', () => {
  it('出した合図を、どの音声宛かと一緒に受ける。外したら受けない', () => {
    const got = vi.fn();
    const off = onVoiceMessage(VOICE_ENDED, got);
    notifyVoiceMessage(VOICE_ENDED, 'm1');
    expect(got).toHaveBeenCalledWith('m1');
    off();
    notifyVoiceMessage(VOICE_ENDED, 'm2');
    expect(got).toHaveBeenCalledTimes(1);
  });

  it('★ 種類が違う合図・detail の無い合図は受けない (以前は detail を ? なしで読み、無ければ投げた)', () => {
    const got = vi.fn();
    const off = onVoiceMessage(VOICE_PLAY, got);
    notifyVoiceMessage(VOICE_ENDED, 'm1');
    expect(() => window.dispatchEvent(new CustomEvent(VOICE_PLAY))).not.toThrow();
    expect(got).not.toHaveBeenCalled();
    off();
  });
});
