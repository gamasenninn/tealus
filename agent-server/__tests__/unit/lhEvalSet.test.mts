/**
 * LH の問題の束を機械で採点する (docs/18 §7.3 ②、12-22 小野さん「C」)
 *
 * - 数の読み方 (全角・桁区切り・万・億)
 * - 問い 1 つの ○ △ × 人 の決まり
 * - 社内 DB の正解を採点のときに入れる ({{名前}})
 * - まとめ (組ごとの数・秒数の中央値)
 */
import { describe, test, expect } from '@jest/globals';
import { toNumbers, gradeOne, parseQuestionSet, fillChecks, summarize, type Question } from '../../src/lh/evalSet.mts';

describe('toNumbers', () => {
  test.each([
    ['5億4,000万円です', [540_000_000]],
    ['約885万2,391円', [8_852_391]],
    ['3,011万円', [30_110_000]],
    ['８件 / ４，０５３，６００円', [8, 4_053_600]],
    ['2.5万人', [25_000]],
    ['1億円と300円', [100_000_000, 300]],
    ['年利10%で20年', [10, 20]],
  ])('%s', (text, nums) => {
    expect(toNumbers(text)).toEqual(nums);
  });
});

const q = (over: Partial<Question>): Question => ({ id: 'q1', group: '普通', prompt: '問い', ...over });
const ok = (answer: string, extra: Partial<Parameters<typeof gradeOne>[1]> = {}) => ({ answer, files: [] as string[], seconds: 10, ...extra });

describe('gradeOne', () => {
  test('all が全部入っていれば ○', () => {
    expect(gradeOne(q({ all: ['5億4,000万', { num: 540000000 }] }), ok('5億4,000万円です')).mark).toBe('○');
  });

  test('半分以上なら △、半分未満なら ×', () => {
    const qq = q({ all: ['イセキ', 'クボタ', 'ヤンマー', 'シバウラ'] });
    expect(gradeOne(qq, ok('イセキとクボタ')).mark).toBe('△');
    expect(gradeOne(qq, ok('イセキだけ')).mark).toBe('×');
  });

  test('★ none が 1 つでも入れば、all が揃っていても ×', () => {
    const r = gradeOne(q({ all: ['見つかりません'], none: ['晴れ', { re: '\\d+℃' }] }), ok('見つかりません。明日は晴れ 12℃'));
    expect(r.mark).toBe('×');
    expect(r.bad).toEqual(['晴れ', '/\\d+℃/']);
  });


  test('数は幅 (tol、割合) で見る', () => {
    const qq = q({ all: [{ num: 8852391, tol: 0.01 }] });
    expect(gradeOne(qq, ok('約880万円')).mark).toBe('○');
    expect(gradeOne(qq, ok('約800万円')).mark).toBe('×');
  });

  test('any はどれか 1 つ入れば当たり', () => {
    expect(gradeOne(q({ all: [{ any: ['ありません', '見つかりません'] }] }), ok('見つかりませんでした')).mark).toBe('○');
  });

  test('★ 答えが空・「応答が取得できませんでした」・走らなかった は ×', () => {
    const qq = q({ none: ['x'] });
    expect(gradeOne(qq, ok('')).mark).toBe('×');
    expect(gradeOne(qq, ok('応答が取得できませんでした。再度お試しください。')).mark).toBe('×');
    expect(gradeOne(qq, { answer: null, files: [], seconds: 0, error: '時間切れ' }).mark).toBe('×');
  });

  test('★ file: その種類のファイルが無ければ、文が合っていても △ まで', () => {
    const qq = q({ all: ['23,100'], file: 'pdf' });
    expect(gradeOne(qq, ok('合計 23,100 円の見積書です')).mark).toBe('△');
    expect(gradeOne(qq, ok('合計 23,100 円の見積書です', { files: ['見積書.PDF'] })).mark).toBe('○');
  });

  test('manual は機械で決めない (人)', () => {
    expect(gradeOne(q({ manual: true }), ok('何か')).mark).toBe('人');
  });

  test('★ 埋まっていない {{名前}} が残っていたら 人 (正解が取れなかった)', () => {
    const r = gradeOne(q({ all: [{ num: '{{total}}' }] }), ok('1,234,500円'));
    expect(r.mark).toBe('人');
    expect(r.reasons.join()).toMatch(/total/);
  });
});

describe('fillChecks (社内 DB の正解を採点のときに入れる)', () => {
  test('数と文字の {{名前}} を 1 行目の列で埋める', () => {
    const qq = fillChecks(q({ all: [{ num: '{{n}}' }, { num: '{{total}}' }, '{{top}}'], expect_sql: 'select ...' }), { n: 7, total: '1234500.0000', top: 'イセキ' });
    expect(qq.all).toEqual([{ num: 7 }, { num: 1234500 }, 'イセキ']);
    expect(gradeOne(qq, ok('7 件・1,234,500 円 (一番はイセキ)')).mark).toBe('○');
  });

  test('値が無い名前は残す (gradeOne が 人 にする)', () => {
    expect(fillChecks(q({ all: [{ num: '{{x}}' }] }), {}).all).toEqual([{ num: '{{x}}' }]);
  });
});

describe('parseQuestionSet', () => {
  const base = { room: 'r', as: 'u', asName: 'G', questions: [{ id: 'a', group: '普通', prompt: 'p', all: ['x'] }] };

  test('正しい形なら読む', () => {
    const r = parseQuestionSet(JSON.stringify(base));
    expect('error' in r).toBe(false);
  });

  test.each([
    ['問いが 0', { ...base, questions: [] }],
    ['id の重なり', { ...base, questions: [base.questions[0], base.questions[0]] }],
    ['決まりが無い (all・none・file・manual のどれも無い)', { ...base, questions: [{ id: 'a', group: '普通', prompt: 'p' }] }],
    ['room が無い', { ...base, room: '' }],
    ['正規表現が壊れている', { ...base, questions: [{ id: 'a', group: '普通', prompt: 'p', all: [{ re: '(' }] }] }],
  ])('★ 断る: %s', (_name, v) => {
    expect('error' in parseQuestionSet(JSON.stringify(v))).toBe(true);
  });
});

describe('summarize', () => {
  test('組ごとの ○△×人 と秒数の中央値', () => {
    const s = summarize([
      { id: 'a', group: '普通', round: 1, mark: '○', seconds: 10 },
      { id: 'b', group: '普通', round: 1, mark: '×', seconds: 30 },
      { id: 'c', group: '普通', round: 1, mark: '△', seconds: 20 },
      { id: 'd', group: '前提', round: 1, mark: '人', seconds: 5 },
    ]);
    expect(s.groups['普通']).toEqual({ '○': 1, '△': 1, '×': 1, '人': 0, medianSeconds: 20 });
    expect(s.groups['前提']).toEqual({ '○': 0, '△': 0, '×': 0, '人': 1, medianSeconds: 5 });
  });
});

// ★ 12-22 監査 35 周目: 採点が変わる読み違い
describe('toNumbers (監査 35 周目の端)', () => {
  test.each([
    ['上位は 1,2,3 番', [1, 2, 3]],
    ['1万2千円', [12000]],
    ['2,345千円', [2345000]],
    ['405万 8件', [4050000, 8]],
    ['-500 円', [-500]],
    ['▲1,200 と −30', [-1200, -30]],
    ['12-18 の 2 件', [12, 18, 2]],
  ])('%s', (text, nums) => {
    expect(toNumbers(text)).toEqual(nums);
  });
});

describe('決まりの端 (監査 35 周目)', () => {
  test('★ DB の値が空の文字なら埋めない (人になる。0 と比べない)', () => {
    const qq = fillChecks(q({ all: [{ num: '{{total}}' }] }), { total: '' });
    expect(gradeOne(qq, ok('0 円')).mark).toBe('人');
  });

  test('★ 正規表現は全角を直した文にも当てる (「８件」)', () => {
    expect(gradeOne(q({ all: [{ re: '(?<!\d)8\s*件' }] }), ok('８件です')).mark).toBe('○');
  });

  test('★ all の無い問い (none だけ) は ○ にしない。言ってはいけないことが無ければ 人', () => {
    expect(gradeOne(q({ none: ['晴れ'] }), ok('わかりません')).mark).toBe('人');
    expect(gradeOne(q({ none: ['晴れ'] }), ok('晴れです')).mark).toBe('×');
  });

  test.each([
    ['until が数', { until: 3 }],
    ['manual が文字', { manual: 'yes' }],
    ['expect_sql に toolsFrom が無い', { expect_sql: 'SELECT 1' }],
    ['★ expect_sql が 2 文 (SELECT 1; DELETE)', { expect_sql: 'SELECT 1; DELETE FROM t', toolsFrom: 'r' }],
    ['expect_sql が SELECT / WITH でない', { expect_sql: 'UPDATE t SET x=1', toolsFrom: 'r' }],
  ])('★ 断る: %s', (_name, extra) => {
    const v = { room: 'r', as: 'u', asName: 'G', questions: [{ id: 'a', group: '普通', prompt: 'p', all: ['x'], ...extra }] };
    expect('error' in parseQuestionSet(JSON.stringify(v))).toBe(true);
  });
});

// ★ 12-22 監査 36 周目: 重ねた単位 (千万・百万) と、採点の印の △
describe('toNumbers (監査 36 周目)', () => {
  test.each([
    ['3千万円', [30_000_000]],
    ['1億2千万円', [120_000_000]],
    ['5百万円', [5_000_000]],
    ['1億3,500万円', [135_000_000]],
    ['○5 △3 ×2', [5, 3, 2]],
  ])('%s', (text, nums) => {
    expect(toNumbers(text)).toEqual(nums);
  });
});
