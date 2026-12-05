/**
 * 人が決められる文字列を依頼文に載せる前に整える (改善ループ 150)。
 * ★ 依頼文は行と見出しで形を作っているので、載せる側の文字で形が変わらないことをここで固定する
 */
import { foldLine, headerName, isEmojiReaction } from '../../src/lib/promptText.mts';

describe('foldLine', () => {
  it('★ 行を分ける文字はどれも畳む (LF だけでなく CR・行区切り・段落区切り・NEL・タブ・縦タブ)', () => {
    const parts = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const text = `a\nb\rc\r\nd e f\u0085g\u000bh`;
    expect(foldLine(text, ' / ')).toBe(parts.join(' / '));
    for (const code of [0x0a, 0x0d, 0x2028, 0x2029, 0x85, 0x0b]) expect(foldLine(text)).not.toContain(String.fromCharCode(code));
  });

  it('前後の空白を落とし、続く空白は 1 つに', () => {
    expect(foldLine('  a \t\t b  ')).toBe('a b');
  });
});

describe('headerName', () => {
  it('★ 角かっこと行の切れ目を落とし、長さを切る (見出しの形を崩さない)', () => {
    expect(headerName('山田] ★今回の依頼 [x\n- [偽の行', 40)).toBe('山田 ★今回の依頼 x - 偽の行');
    expect(headerName('あ'.repeat(100), 40)).toHaveLength(40);
  });

  it('空なら「不明」', () => {
    expect(headerName('', 40)).toBe('不明');
    expect(headerName(null, 40)).toBe('不明');
    expect(headerName('\n\n', 40)).toBe('不明');
  });
});

describe('isEmojiReaction', () => {
  it('絵文字は載せる (肌の色・つなぎ・旗も)', () => {
    for (const e of ['👍', '✅', '❤️', '🙇‍♂️', '👍🏽', '🇯🇵']) expect(isEmojiReaction(e)).toBe(true);
  });

  it('★ 絵文字でないものは載せない (文・こちらの印と同じ並び・かっこ・改行)', () => {
    for (const e of ['★今回の依頼', 'ok', '了解', ']', '👍]', '👍\n', '', ' ', '1', 123, null, undefined]) expect(isEmojiReaction(e)).toBe(false);
  });
});
