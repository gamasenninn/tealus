/**
 * 読み上げは最後に触った端末だけ (2026-12-10、小野さん判断 B。docs/07 §3.4)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  getDeviceId, setActiveDevice, shouldReadAloudHere, startActiveDeviceReporting, resetActiveDeviceForTest,
} from '../../src/services/activeDevice';

describe('activeDevice', () => {
  beforeEach(() => {
    localStorage.clear();
    resetActiveDeviceForTest();
  });

  it('端末の目印は 1 度作ったら同じものを返す (localStorage に残す)', () => {
    const a = getDeviceId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(getDeviceId()).toBe(a);
    expect(localStorage.getItem('tealusDeviceId')).toBe(a);
  });

  it('★ まだ誰も決まっていない (null) なら鳴らす = 今までどおり', () => {
    expect(shouldReadAloudHere()).toBe(true);
    setActiveDevice(null);
    expect(shouldReadAloudHere()).toBe(true);
  });

  it('★★ いまの端末が自分なら鳴らし、別の端末なら鳴らさない', () => {
    setActiveDevice(getDeviceId());
    expect(shouldReadAloudHere()).toBe(true);
    setActiveDevice('other-device');
    expect(shouldReadAloudHere()).toBe(false);
  });

  it('★ 触ったら、自分がいまの端末でないときだけ知らせる (触るたびには送らない)', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    setActiveDevice('other-device');
    document.dispatchEvent(new Event('pointerdown'));
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(getDeviceId());
    expect(shouldReadAloudHere()).toBe(true);   // 本体の返事を待たずに自分を「いま」にする
    document.dispatchEvent(new Event('keydown'));
    document.dispatchEvent(new Event('touchstart'));
    expect(emit).toHaveBeenCalledTimes(1);
    stop();
  });

  it('★ まだ誰も決まっていないときに触っても知らせる', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    document.dispatchEvent(new Event('keydown'));
    expect(emit).toHaveBeenCalledTimes(1);
    stop();
  });

  it('★★ マウスが通っただけ (pointermove) では知らせない', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    setActiveDevice('other-device');
    document.dispatchEvent(new Event('pointermove'));
    expect(emit).not.toHaveBeenCalled();
    expect(shouldReadAloudHere()).toBe(false);
    stop();
  });

  it('止めたあとは知らせない', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    stop();
    setActiveDevice('other-device');
    document.dispatchEvent(new Event('pointerdown'));
    expect(emit).not.toHaveBeenCalled();
  });
});
