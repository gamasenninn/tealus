/**
 * ★ 12-18 LH 段階 4: 手元の AI に渡す計算の道具 (ハーネスの中で計算する。外の MCP には出さない)。
 * qwen3.5:9b が「1人2,000円を27万人に配るといくら」を 2 回とも 54 億円と答えた (正しくは 5 億 4,000 万円)。
 * 小さいモデルに桁を数えさせず、機械で計算した数を渡す (docs/18 §7.0.2 の「機械で集めた事実を渡す」)。
 *
 * 読めるのは数・+ - * /・括弧・小数点・桁区切りのカンマだけ (eval は使わない)。
 */
import type { Bridge } from './toolBridge.mts';

export function calculate(expression: string): number {
  const src = expression.replace(/,/g, '').replace(/\s+/g, '');
  if (!src) throw new Error('式が空です');
  let i = 0;
  const peek = () => src[i];
  function number(): number {
    const m = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (!m) throw new Error(`数が読めません (${i + 1} 文字目)`);
    i += m[0].length;
    return Number(m[0]);
  }
  function factor(): number {
    if (peek() === '-') { i++; return -factor(); }
    if (peek() === '+') { i++; return factor(); }
    if (peek() === '(') {
      i++;
      const v = expr();
      if (peek() !== ')') throw new Error('括弧が閉じていません');
      i++;
      return v;
    }
    return number();
  }
  function term(): number {
    let v = factor();
    for (;;) {
      if (peek() === '*' && src[i + 1] === '*') throw new Error('** は使えません');
      if (peek() === '*') { i++; v *= factor(); }
      else if (peek() === '/') {
        i++;
        const d = factor();
        if (d === 0) throw new Error('0 で割れません');
        v /= d;
      } else return v;
    }
  }
  function expr(): number {
    let v = term();
    for (;;) {
      if (peek() === '+') { i++; v += term(); }
      else if (peek() === '-') { i++; v -= term(); }
      else return v;
    }
  }
  const v = expr();
  if (i !== src.length) throw new Error(`読めない文字があります (${i + 1} 文字目)`);
  if (!Number.isFinite(v)) throw new Error('答えが数になりません');
  return v;
}

/** 日本の読み方 (億・万)。整数の大きい数だけ */
function japaneseReading(v: number): string | null {
  if (!Number.isInteger(v) || Math.abs(v) < 10_000) return null;
  const sign = v < 0 ? '-' : '';
  let n = Math.abs(v);
  const parts: string[] = [];
  const oku = Math.floor(n / 1e8);
  if (oku) { parts.push(`${oku.toLocaleString('en-US')}億`); n -= oku * 1e8; }
  const man = Math.floor(n / 1e4);
  if (man) { parts.push(`${man.toLocaleString('en-US')}万`); n -= man * 1e4; }
  if (n) parts.push(n.toLocaleString('en-US'));
  return sign + parts.join('');
}

const SPEC = {
  type: 'function' as const,
  function: {
    name: 'calculate',
    description: '計算する (四則と括弧)。数の計算は自分でせず、必ずこれを使う。例: {"expression": "2000 * 270000"}',
    parameters: { type: 'object', properties: { expression: { type: 'string', description: '式。数と + - * / ( ) だけ' } }, required: ['expression'] },
  },
};

/** 橋に計算の道具を足す。calculate は橋に渡さず手元で計算する */
export function withCalculator(bridge: Bridge): Bridge {
  return {
    ...bridge,
    specs: [...bridge.specs, SPEC],
    async call(name, args) {
      if (name !== 'calculate') return bridge.call(name, args);
      const expression = String(args.expression ?? '');
      try {
        const v = calculate(expression);
        const reading = japaneseReading(v);
        return `${expression} = ${v.toLocaleString('en-US', { maximumFractionDigits: 6 })}${reading ? ` (${reading})` : ''}`;
      } catch (err) {
        return `エラー: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
