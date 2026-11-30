import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createWakeLockHolder } from '../../src/utils/wakeLock';

/**
 * 画面の点灯 (Wake Lock) の持ち方 (リファクタリングループ 6、11-30)。
 * ★ 3 か所 (連続再生・録音・アプリパネル) が別々に持っていて、守りがあったのは連続再生だけだった:
 *   取りに行っている間に離すと言われたら取れたあとで離す・裏へ回って外れたら戻ったとき取り直す・離すときの失敗を拾う
 */
type FakeLock = { released: boolean; release: () => Promise<void>; addEventListener: (t: string, f: () => void) => void; fire: () => void };

function installFakeWakeLock() {
  const locks: FakeLock[] = [];
  const pending: Array<(l: FakeLock) => void> = [];
  const make = (): FakeLock => {
    let onRelease: (() => void) | null = null;
    const l: FakeLock = {
      released: false,
      release: vi.fn(async () => { l.released = true; onRelease?.(); }),
      addEventListener: (_t, f) => { onRelease = f; },
      fire: () => { l.released = true; onRelease?.(); },
    };
    locks.push(l);
    return l;
  };
  const request = vi.fn(() => new Promise<FakeLock>((resolve) => pending.push(resolve)));
  Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
  const grant = async () => { const r = pending.shift(); r?.(make()); await Promise.resolve(); await Promise.resolve(); };
  return { locks, request, grant };
}

let visibility = 'visible';
beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
});
afterEach(() => { delete (navigator as unknown as { wakeLock?: unknown }).wakeLock; });

describe('createWakeLockHolder', () => {
  it('取る・離す', async () => {
    const f = installFakeWakeLock();
    const h = createWakeLockHolder();
    h.acquire();
    await f.grant();
    expect(f.locks).toHaveLength(1);
    h.release();
    expect(f.locks[0].released).toBe(true);
    h.dispose();
  });

  it('取りに行っている間に離すと言われたら、取れたあとで離す (以前は点いたまま残った)', async () => {
    const f = installFakeWakeLock();
    const h = createWakeLockHolder();
    h.acquire();
    h.release();
    await f.grant();
    expect(f.locks[0].released).toBe(true);
    h.dispose();
  });

  it('二重に取りに行かない', async () => {
    const f = installFakeWakeLock();
    const h = createWakeLockHolder();
    h.acquire(); h.acquire();
    await f.grant();
    h.acquire();
    expect(f.request).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  it('裏へ回ってブラウザが外したら、戻ったときまだ要るなら取り直す', async () => {
    const f = installFakeWakeLock();
    const h = createWakeLockHolder();
    h.acquire();
    await f.grant();
    visibility = 'hidden';
    f.locks[0].fire();
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(f.request).toHaveBeenCalledTimes(2);
    h.release();
    await f.grant();
    expect(f.locks[1].released).toBe(true);
    h.dispose();
  });

  it('離したあとは戻っても取り直さない。dispose のあとも取り直さない', async () => {
    const f = installFakeWakeLock();
    const h = createWakeLockHolder();
    h.acquire();
    await f.grant();
    h.release();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(f.request).toHaveBeenCalledTimes(1);
    h.acquire();
    await f.grant();
    h.dispose();
    expect(f.locks[1].released).toBe(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it('Wake Lock の無いブラウザでは何もしない (投げない)', () => {
    const h = createWakeLockHolder();
    expect(() => { h.acquire(); h.release(); h.dispose(); }).not.toThrow();
  });
});
