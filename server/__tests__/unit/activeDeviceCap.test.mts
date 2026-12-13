/**
 * 改善ループ 164: 1 人が覚える部屋の数に上限 (でたらめな部屋の ID を送り続けても際限なく増えない)
 */
import { setActiveDevice, getActiveDevice, activeDevicesOf, clearActiveDevices, MAX_ROOMS_PER_USER } from '../../src/socket/activeDevice.mts';

const room = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('activeDevice の上限', () => {
  beforeEach(() => clearActiveDevices());

  it('★ 上限を超えたら、古く触った部屋から忘れる', () => {
    for (let i = 0; i < MAX_ROOMS_PER_USER + 5; i++) setActiveDevice('u1', room(i), 'd1');
    expect(Object.keys(activeDevicesOf('u1'))).toHaveLength(MAX_ROOMS_PER_USER);
    expect(getActiveDevice('u1', room(0))).toBeNull();
    expect(getActiveDevice('u1', room(MAX_ROOMS_PER_USER + 4))).toBe('d1');
  });

  it('★ 触り直した部屋は新しい側へ移る (よく使う部屋は忘れない)', () => {
    for (let i = 0; i < MAX_ROOMS_PER_USER; i++) setActiveDevice('u1', room(i), 'd1');
    setActiveDevice('u1', room(0), 'd2');            // 0 を触り直す
    setActiveDevice('u1', room(9999), 'd1');         // 1 つ溢れる → 1 が消える
    expect(getActiveDevice('u1', room(0))).toBe('d2');
    expect(getActiveDevice('u1', room(1))).toBeNull();
  });

  it('ほかの人の分は数えない', () => {
    for (let i = 0; i < MAX_ROOMS_PER_USER + 1; i++) setActiveDevice('u1', room(i), 'd1');
    setActiveDevice('u2', room(0), 'd9');
    expect(getActiveDevice('u2', room(0))).toBe('d9');
  });
});
