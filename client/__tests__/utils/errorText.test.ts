import { describe, it, expect } from 'vitest';
import { errorText, withReason } from '../../src/utils/errorText';

// リファクタリングループ 9 (11-30)
describe('errorText', () => {
  it('Error の message・文字の throw・それ以外は fallback', () => {
    expect(errorText(new Error('部屋がありません'))).toBe('部屋がありません');
    expect(errorText('切れました')).toBe('切れました');
    expect(errorText({ a: 1 })).toBe('原因不明');
    expect(errorText(new Error(''))).toBe('原因不明');
    expect(errorText(null, '')).toBe('');
  });
});

describe('withReason', () => {
  it('理由があれば「: 理由」、無ければ付けない (以前は「転送に失敗しました: 」で切れた)', () => {
    expect(withReason('転送に失敗しました', new Error('403'))).toBe('転送に失敗しました: 403');
    expect(withReason('転送に失敗しました', { x: 1 })).toBe('転送に失敗しました');
  });
});
