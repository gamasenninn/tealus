/**
 * 音声の進み具合 (進み・長さ・今の位置・押した所へ飛ぶ) (リファクタリングループ 47、12-01)
 * ★ 吹き出し (VoiceBubble) と手直しの窓 (VoiceEditModal) が同じ処理を写しで持っていた
 */
import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAudioProgress } from '../../src/hooks/useAudioProgress';

function fakeAudio(duration: number, currentTime = 0) {
  return { duration, currentTime } as unknown as HTMLAudioElement;
}

describe('useAudioProgress', () => {
  it('★ 進むたびに、長さ・今の位置・割合を写す', () => {
    const audio = fakeAudio(40, 10);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    act(() => { result.current.audioHandlers.onTimeUpdate(); });
    expect(result.current).toMatchObject({ duration: 40, currentTime: 10, progress: 25 });
  });

  it.each([Infinity, 0, NaN])('長さが分からない (%s) うちは何も変えない (webm は最初 Infinity)', (d) => {
    const audio = fakeAudio(d, 3);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    act(() => { result.current.audioHandlers.onTimeUpdate(); });
    expect(result.current).toMatchObject({ duration: 0, currentTime: 0, progress: 0 });
  });

  it('長さが分かったら (loadedmetadata・durationchange) 長さだけ写す', () => {
    const audio = fakeAudio(12);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    act(() => { result.current.audioHandlers.onDurationChange(); });
    expect(result.current.duration).toBe(12);
  });

  it('★ 押した所へ飛ぶ (幅の割合 × 長さ)', () => {
    const audio = fakeAudio(60);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    const bar = { getBoundingClientRect: () => ({ left: 100, width: 200 }) };
    act(() => { result.current.seekToClick({ clientX: 150, currentTarget: bar } as never); });
    expect(audio.currentTime).toBe(15);
  });

  it('前後へ飛ぶ (0 と長さの間に収める)', () => {
    const audio = fakeAudio(30, 25);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    act(() => { result.current.seekBy(10); });
    expect(audio.currentTime).toBe(30);
    expect(result.current).toMatchObject({ currentTime: 30, progress: 100 });   // 止めたままでも表示が動く
    act(() => { result.current.seekBy(-100); });
    expect(audio.currentTime).toBe(0);
  });

  it('reset で頭に戻す (聞き終わった・止められた)', () => {
    const audio = fakeAudio(40, 20);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    act(() => { result.current.audioHandlers.onTimeUpdate(); });
    act(() => { result.current.reset(); });
    expect(result.current).toMatchObject({ progress: 0, currentTime: 0, duration: 40 });
  });

  it('reset({ duration: true }) は長さも消す (手直しの窓で別の音声に替えたとき)', () => {
    const audio = fakeAudio(40, 20);
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    act(() => { result.current.audioHandlers.onTimeUpdate(); });
    act(() => { result.current.reset({ duration: true }); });
    expect(result.current).toMatchObject({ progress: 0, currentTime: 0, duration: 0 });
  });

  it('音声がまだ無い (ref が null) ときは何もしない', () => {
    const { result } = renderHook(() => useAudioProgress({ current: null }));
    act(() => { result.current.audioHandlers.onTimeUpdate(); result.current.seekBy(5); });
    expect(result.current.progress).toBe(0);
  });
});

// リファクタリングループ 48 (12-01): 長さがまだ分からない (webm は最初 Infinity) うちにバーを押すと、
// 有限でない位置を入れていた (ブラウザは TypeError を投げる)。押しても何もしない
describe('useAudioProgress — 長さが分からないうちのバー', () => {
  it.each([Infinity, NaN, 0])('★ 長さ %s ではバーを押しても位置を変えない', (d) => {
    let set: unknown = 'まだ';
    const audio = { duration: d, get currentTime() { return 0; }, set currentTime(v: unknown) { set = v; } } as unknown as HTMLAudioElement;
    const { result } = renderHook(() => useAudioProgress({ current: audio }));
    const bar = { getBoundingClientRect: () => ({ left: 0, width: 100 }) };
    act(() => { result.current.seekToClick({ clientX: 50, currentTarget: bar } as never); });
    expect(set).toBe('まだ');
  });
});
