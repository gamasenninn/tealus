/**
 * 同じ端末で同じ部屋を 2 つのタブ (やマルチトークのパネル) で開いていても、自動の読み上げは 1 回だけ
 * (2026-12-12 改善ループのフォーム 6 番 A。docs/07 §3.4)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { claimTtsOnce, TTS_ONCE_TTL_MS, TTS_DEFER_MS } from '../../src/services/ttsOnce';

describe('claimTtsOnce', () => {
  beforeEach(() => { localStorage.clear(); vi.useRealTimers(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('★ 同じ鍵は最初の 1 回だけ true', async () => {
    expect(await claimTtsOnce('/api/bot/tts-audio/abc')).toBe(true);
    expect(await claimTtsOnce('/api/bot/tts-audio/abc')).toBe(false);
    expect(await claimTtsOnce('/api/bot/tts-audio/def')).toBe(true);
  });

  it('★ 時間が過ぎたら同じ鍵でもまた鳴らす (同じ文を後で読ませたとき)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
    expect(await claimTtsOnce('k')).toBe(true);
    vi.setSystemTime(Date.now() + TTS_ONCE_TTL_MS + 1);
    expect(await claimTtsOnce('k')).toBe(true);
  });

  it('★★ 同時に来ても 1 つだけ通る (navigator.locks で順に確かめる)', async () => {
    let tail: Promise<unknown> = Promise.resolve();
    const locks = {
      request: (_name: string, cb: () => Promise<boolean>) => {
        const run = tail.then(() => cb());
        tail = run.catch(() => {});
        return run;
      },
    };
    vi.stubGlobal('navigator', { ...navigator, locks });
    const got = await Promise.all([claimTtsOnce('same'), claimTtsOnce('same'), claimTtsOnce('same')]);
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('localStorage が壊れていても鳴らす (読めないなら今までどおり)', async () => {
    localStorage.setItem('tealusTtsRecent', '{not json');
    expect(await claimTtsOnce('x')).toBe(true);
  });
  it('★ 改善ループ 164: 一度も触っていないタブは遅れて取りに行く (触っているタブが先に取る)', async () => {
    vi.stubGlobal('navigator', { ...navigator, userActivation: { hasBeenActive: false }, locks: undefined });
    const idle = claimTtsOnce('k-defer');            // 触っていないタブ
    vi.stubGlobal('navigator', { ...navigator, userActivation: { hasBeenActive: true }, locks: undefined });
    expect(await claimTtsOnce('k-defer')).toBe(true);   // 触っているタブがあとから来ても先に取る
    expect(await idle).toBe(false);
    expect(TTS_DEFER_MS).toBeGreaterThan(0);
  });
});
