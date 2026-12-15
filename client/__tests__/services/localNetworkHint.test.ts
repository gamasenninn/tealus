/**
 * Android で声の通り道がつながらないときの案内 (#686、小野さん判断 B 12-11)。
 * ★ Android は Chrome に「付近のデバイス」の権限が無いと、社内の機械 (rtc-server) へ直接の通信を OS が止める。
 *   許可したあとも Chrome を強制停止して開き直すまで効かなかった。何も出ないと「トランシーバーが使えない」で終わる
 */
import { describe, it, expect } from 'vitest';
import { isAndroid, watchSendConnect, LOCAL_NETWORK_HINT } from '../../../shared/localNetworkHint.mts';

const fakeTimers = () => {
  const pending = new Map<number, () => void>();
  let next = 1;
  return {
    setTimer: (fn: () => void) => { const id = next++; pending.set(id, fn); return id; },
    clearTimer: (id: unknown) => { pending.delete(id as number); },
    fire: () => { const fns = [...pending.values()]; pending.clear(); fns.forEach((fn) => fn()); },
  };
};

describe('isAndroid', () => {
  it('★ UA に Android があれば true (Chrome は版を「10」に固定しているので版は見ない)', () => {
    expect(isAndroid('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36')).toBe(true);
  });
  it('iPhone と PC は false', () => {
    expect(isAndroid('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15')).toBe(false);
    expect(isAndroid('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/158.0.0.0')).toBe(false);
  });
});

describe('watchSendConnect', () => {
  it('★★ 決めた時間がたってもつながっていなければ、1 度だけ知らせる', () => {
    const t = fakeTimers();
    let state = 'connecting';
    let calls = 0;
    watchSendConnect(() => state, () => { calls++; }, { ms: 10_000, setTimer: t.setTimer, clearTimer: t.clearTimer });
    expect(calls).toBe(0);
    t.fire();
    expect(calls).toBe(1);
    state = 'new';
    t.fire();
    expect(calls).toBe(1);
  });

  it('★ つながっていれば知らせない', () => {
    const t = fakeTimers();
    let calls = 0;
    watchSendConnect(() => 'connected', () => { calls++; }, { ms: 10_000, setTimer: t.setTimer, clearTimer: t.clearTimer });
    t.fire();
    expect(calls).toBe(0);
  });

  it('★ 止めた (切った・部屋を出た) あとは知らせない', () => {
    const t = fakeTimers();
    let calls = 0;
    const stop = watchSendConnect(() => 'new', () => { calls++; }, { ms: 10_000, setTimer: t.setTimer, clearTimer: t.clearTimer });
    stop();
    t.fire();
    expect(calls).toBe(0);
  });

  it('★ 閉じた通り道 (closed) は知らせない', () => {
    const t = fakeTimers();
    let calls = 0;
    watchSendConnect(() => 'closed', () => { calls++; }, { ms: 10_000, setTimer: t.setTimer, clearTimer: t.clearTimer });
    t.fire();
    expect(calls).toBe(0);
  });
});

describe('LOCAL_NETWORK_HINT', () => {
  it('★ 直し方の 3 つ (付近のデバイス・許可・強制停止) が入っている', () => {
    expect(LOCAL_NETWORK_HINT).toContain('付近のデバイス');
    expect(LOCAL_NETWORK_HINT).toContain('許可');
    expect(LOCAL_NETWORK_HINT).toContain('強制停止');
  });
});
