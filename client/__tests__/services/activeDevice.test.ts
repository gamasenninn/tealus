/**
 * 読み上げは、部屋ごとに最後に触った端末だけ (2026-12-10 小野さん判断 B。12-12 フォーム 4 番 A で部屋ごと。docs/07 §3.4)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  getDeviceId, setActiveDevice, setActiveDevices, shouldReadAloudHere, startActiveDeviceReporting,
  noteRoomOpened, noteRoomLeft, resetActiveDeviceForTest, applyActiveDevice,
} from '../../src/services/activeDevice';

const X = '11111111-1111-4111-8111-111111111111';
const Y = '22222222-2222-4222-8222-222222222222';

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

  it('★ その部屋でまだ誰も決まっていなければ鳴らす = 今までどおり', () => {
    expect(shouldReadAloudHere(X)).toBe(true);
    setActiveDevice(X, null);
    expect(shouldReadAloudHere(X)).toBe(true);
  });

  it('★★ 部屋ごとに見る: X は別の端末・Y は自分なら、X は鳴らさず Y は鳴らす', () => {
    setActiveDevice(X, 'other-device');
    setActiveDevice(Y, getDeviceId());
    expect(shouldReadAloudHere(X)).toBe(false);
    expect(shouldReadAloudHere(Y)).toBe(true);
  });

  it('つないだときの一覧で置き換える (一覧に無い部屋は「まだ誰も」)', () => {
    setActiveDevice(X, 'other-device');
    setActiveDevices({ [Y]: 'other-device' });
    expect(shouldReadAloudHere(X)).toBe(true);
    expect(shouldReadAloudHere(Y)).toBe(false);
  });

  it('★ 触ったら、開いている部屋について、自分がいまの端末でないときだけ知らせる', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    noteRoomOpened(X, emit);
    emit.mockClear();
    setActiveDevice(X, 'other-device');
    document.dispatchEvent(new Event('pointerdown'));
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(getDeviceId(), X);
    expect(shouldReadAloudHere(X)).toBe(true);   // 本体の返事を待たずに自分を「いま」にする
    document.dispatchEvent(new Event('keydown'));
    expect(emit).toHaveBeenCalledTimes(1);
    stop();
  });

  it('★ 部屋を開いていない (一覧だけ) ときは、触っても知らせない', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    document.dispatchEvent(new Event('pointerdown'));
    expect(emit).not.toHaveBeenCalled();
    stop();
  });

  it('★★ 部屋を開いたら、それも触ったとして知らせる (開くのは人の操作)', () => {
    const emit = vi.fn();
    noteRoomOpened(Y, emit);
    expect(emit).toHaveBeenCalledWith(getDeviceId(), Y);
    expect(shouldReadAloudHere(Y)).toBe(true);
  });

  it('★★ 部屋を離れたら、自分がいまの端末のときだけ手放す', () => {
    const emit = vi.fn();
    const release = vi.fn();
    noteRoomOpened(Y, emit);
    noteRoomLeft(Y, release);
    expect(release).toHaveBeenCalledWith(getDeviceId(), Y);
    expect(shouldReadAloudHere(Y)).toBe(true);   // 手放した = まだ誰も
    release.mockClear();
    setActiveDevice(X, 'other-device');
    noteRoomOpened(X, emit);
    setActiveDevice(X, 'other-device');   // 別の端末があとから触った
    noteRoomLeft(X, release);
    expect(release).not.toHaveBeenCalled();
    expect(shouldReadAloudHere(X)).toBe(false);
  });

  it('★★ マウスが通っただけ (pointermove) では知らせない', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    noteRoomOpened(X, vi.fn());
    setActiveDevice(X, 'other-device');
    document.dispatchEvent(new Event('pointermove'));
    expect(emit).not.toHaveBeenCalled();
    expect(shouldReadAloudHere(X)).toBe(false);
    stop();
  });

  it('止めたあとは知らせない', () => {
    const emit = vi.fn();
    const stop = startActiveDeviceReporting(emit);
    stop();
    noteRoomOpened(X, vi.fn());
    setActiveDevice(X, 'other-device');
    document.dispatchEvent(new Event('pointerdown'));
    expect(emit).not.toHaveBeenCalled();
  });
  it('★ 改善ループ 163: 同じ端末の別のタブが手放したら、まだ開いて見えているこの窓が取り直す', () => {
    const emit = vi.fn();
    noteRoomOpened(X, emit);                   // この窓は X を開いている (目印 = この端末)
    emit.mockClear();
    applyActiveDevice(X, null, emit);          // 同じ端末の別のタブが離れて、本体が「手放された」を配った
    expect(emit).toHaveBeenCalledWith(getDeviceId(), X);
    expect(shouldReadAloudHere(X)).toBe(true);
  });

  it('★ 手放されたのがほかの端末の目印なら取り直さない (ほかの端末の手放しで、この端末へ移さない)', () => {
    const emit = vi.fn();
    noteRoomOpened(X, emit);
    setActiveDevice(X, 'other-device');        // そのあと別の端末が X を触った
    emit.mockClear();
    applyActiveDevice(X, null, emit);
    expect(emit).not.toHaveBeenCalled();
  });

  it('この窓が X を開いていなければ取り直さない', () => {
    const emit = vi.fn();
    noteRoomOpened(X, emit);
    noteRoomOpened(Y, emit);                   // Y へ移った (X の目印はこの端末のまま)
    emit.mockClear();
    applyActiveDevice(X, null, emit);
    expect(emit).not.toHaveBeenCalled();
  });
});
