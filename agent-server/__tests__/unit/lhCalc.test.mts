/**
 * ★ 12-18 LH: 手元の AI に計算の道具を渡す (qwen3.5:9b が「1人2,000円を27万人」を 2 回とも 54 億円と答えた。正しくは 5 億 4,000 万円)
 */
import { calculate, withCalculator } from '../../src/lh/calc.mts';
import type { Bridge } from '../../src/lh/toolBridge.mts';

describe('calculate', () => {
  it('四則と括弧・小数・桁区切りのカンマ', () => {
    expect(calculate('2000 * 270000')).toBe(540000000);
    expect(calculate('2,000 * 270,000')).toBe(540000000);
    expect(calculate('(1 + 2) * 3 - 4 / 2')).toBe(7);
    expect(calculate('-3 + 0.5')).toBe(-2.5);
    expect(calculate('5603 / 925')).toBeCloseTo(6.0573, 3);
  });

  it('数と記号のほかは断る (式として読めない・0 で割る)', () => {
    expect(() => calculate('process.exit()')).toThrow();
    expect(() => calculate('2 ** 3')).toThrow();
    expect(() => calculate('1 / 0')).toThrow();
    expect(() => calculate('(1 + 2')).toThrow();
    expect(() => calculate('')).toThrow();
  });
});

describe('withCalculator', () => {
  const base = (): Bridge => ({ specs: [{ type: 'function', function: { name: 'search_messages', description: '', parameters: {} } }], refused: [], async call(n) { return `橋: ${n}`; }, async close() {} });

  it('道具の一覧に calculate を足し、calculate は橋に渡さず手元で計算する (日本の読み方も添える)', async () => {
    const b = withCalculator(base());
    expect(b.specs.map((s) => s.function.name)).toEqual(['search_messages', 'calculate']);
    expect(await b.call('calculate', { expression: '2000 * 270000' })).toBe('2000 * 270000 = 540,000,000 (5億4,000万)');
    expect(await b.call('search_messages', {})).toBe('橋: search_messages');
  });

  it('式が読めなければエラーの文を返す (便は止めない)', async () => {
    expect(await withCalculator(base()).call('calculate', { expression: 'abc' })).toMatch(/^エラー: /);
  });
});
