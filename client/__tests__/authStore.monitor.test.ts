/**
 * docs/19 §4.3: /monitor を開いたときは、起動の処理でチャットの socket を張らない (管理者のチャットの socket は全部屋に入る)
 */
import { describe, it, expect } from 'vitest';
import { shouldConnectChatSocket } from '../src/stores/authStore';

describe('shouldConnectChatSocket', () => {
  it('/monitor では張らない', () => {
    expect(shouldConnectChatSocket('/monitor')).toBe(false);
    expect(shouldConnectChatSocket('/monitor/')).toBe(false);
  });
  it('ほかの画面では張る', () => {
    expect(shouldConnectChatSocket('/')).toBe(true);
    expect(shouldConnectChatSocket('/rooms/x')).toBe(true);
    expect(shouldConnectChatSocket('/monitoring')).toBe(true);
  });
});
