/**
 * 12-12 小野さん「Q0 の問いが、どの音声のどこかわからない」への実験。
 * フォームの問いに「どの投稿の何秒目か」(source) を持たせ、そこから編集画面を開く。
 */
import { describe, it, expect, vi } from 'vitest';
import { formSourceOf, formatAt, requestOpenSource, onOpenSource } from '../src/utils/formSource';

const ID = '11111111-2222-4333-8444-555555555555';

describe('formSourceOf', () => {
  it('message_id と秒 (数) を読む', () => {
    expect(formSourceOf({ source: { message_id: ID, at: 109 } })).toEqual({ messageId: ID, at: 109 });
  });

  it('秒は "1:49" や "1:02:03" の書き方でもよい (問いの文面の [1:49] をそのまま写せる)', () => {
    expect(formSourceOf({ source: { message_id: ID, at: '1:49' } })).toEqual({ messageId: ID, at: 109 });
    expect(formSourceOf({ source: { message_id: ID, at: '1:02:03' } })).toEqual({ messageId: ID, at: 3723 });
  });

  it('秒が無い・読めないときは場所だけ (at は null)', () => {
    expect(formSourceOf({ source: { message_id: ID } })).toEqual({ messageId: ID, at: null });
    expect(formSourceOf({ source: { message_id: ID, at: -3 } })).toEqual({ messageId: ID, at: null });
    expect(formSourceOf({ source: { message_id: ID, at: 'abc' } })).toEqual({ messageId: ID, at: null });
  });

  it('source が無い・ID の形でないときは null (フォームそのものは壊さない)', () => {
    expect(formSourceOf({})).toBeNull();
    expect(formSourceOf({ source: null })).toBeNull();
    expect(formSourceOf({ source: { message_id: 'sum_88422' } })).toBeNull();
    expect(formSourceOf({ source: 'x' })).toBeNull();
  });
});

describe('formatAt', () => {
  it('m:ss / h:mm:ss で書く', () => {
    expect(formatAt(0)).toBe('0:00');
    expect(formatAt(109)).toBe('1:49');
    expect(formatAt(3723)).toBe('1:02:03');
  });
});

describe('requestOpenSource / onOpenSource', () => {
  it('自分宛の合図だけを受け、秒を渡す', () => {
    const mine = vi.fn();
    const other = vi.fn();
    const off1 = onOpenSource(ID, mine);
    const off2 = onOpenSource('other', other);
    requestOpenSource({ messageId: ID, at: 42 });
    expect(mine).toHaveBeenCalledWith(42);
    expect(other).not.toHaveBeenCalled();
    off1(); off2();
    requestOpenSource({ messageId: ID, at: 1 });
    expect(mine).toHaveBeenCalledTimes(1);
  });
});
