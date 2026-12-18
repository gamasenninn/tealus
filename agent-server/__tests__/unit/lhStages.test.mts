/**
 * LH 段階 2 (docs/18 §7.0) — ① 見立て → ③ v2 → ④ 確かめ (→ ③ を 1 回)。
 * ★ ① の結果は依頼の後ろに足す (前を変えない)・終わりの条件は ① で先に書く・④ は書き直さない
 * ★ ① / ④ が失敗しても便は止めない (① 無し = 今の v2 と同じ。④ 無し = 「確かめていない」)
 */
import { runStaged, appendAssessment, buildCheckPrompt, buildAssessPrompt, budgetFor, DEFAULT_LIMITS, appendPremise, FIXED_DONE_WHEN, type Ask, type Assessment } from '../../src/lh/stages.mts';

const A: Assessment = { reading: 'URL を読んで要点', needs_clarification: false, clarification_reason: '', done_when: ['要点を 3 行で', 'できることを添える'], steps: '1' };
const json = (o: unknown) => ({ text: JSON.stringify(o), usage: { input: 1, cached: 0, output: 1 } });

function clock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('組み立て', () => {
  it('③ に渡す依頼は元の依頼で始まり、見立てを後ろに足す', () => {
    const p = appendAssessment('<<依頼>>', A);
    expect(p.startsWith('<<依頼>>\n')).toBe(true);
    expect(p).toContain('聞き返さずに');
    expect(p).toContain('要点を 3 行で');
  });
  it('聞き返しが要ると見たときは、その理由を渡す (「聞き返さずに」とは書かない)', () => {
    const p = appendAssessment('<<依頼>>', { ...A, needs_clarification: true, clarification_reason: '宛先が無い' });
    expect(p).toContain('宛先が無い');
    expect(p).not.toContain('聞き返さずに');
  });
  it('① は「読める解釈があれば聞き返さない」、④ は聞き返しだけ・分からないで終わりを足りないに数える', () => {
    expect(buildAssessPrompt('x')).toMatch(/読める解釈が 1 つでもあれば false/);
    const c = buildCheckPrompt('x', A, '答え');
    expect(c).toMatch(/聞き返しだけで終わっている/);
    expect(c).toMatch(/確かめる場所や代わりの手を言っていない/);
    expect(c).toContain('- 要点を 3 行で');
  });
  it('★ 12-16 1 回目の束の問い 1: 見立てが「今の設定を明言する」を求めて、根拠の無い言い切りを招いた → 求めない・確かめで数える', () => {
    expect(buildAssessPrompt('x')).toMatch(/「明言する」「断定する」と書かない/);
    expect(buildCheckPrompt('x', A, '答え')).toMatch(/根拠の無い言い切り/);
  });
  it('★ 12-17 前提が崩れる問い B・F: 見立てが依頼の前提 (日付・会の名前) をそのまま目標に書き、③ が近い物を当てはめた → 前提は「あるかを確かめる」項目にさせる', () => {
    const p = buildAssessPrompt('x');
    expect(p).toMatch(/依頼が名指しする日付・名前・物は、あると決めつけない/);
    expect(p).toMatch(/無ければ「無い」と言い、近い物を別の物として示す/);
  });
  it('★ 12-16 2 回目: ③ が使った道具を ④ に渡す。道具で読んだ値は根拠あり・道具なしの言い切りだけ数える', () => {
    const used = buildCheckPrompt('x', A, '答え', ['メッセージ確認中...', 'execute_sql を実行中...']);
    expect(used).toContain('- execute_sql を実行中...');
    expect(used).toMatch(/道具で読んだ値・内容は中身がここに見えなくても根拠あり/);
    expect(buildCheckPrompt('x', A, '答え', [])).toContain('- なし (道具を使っていない)');
    expect(buildCheckPrompt('x', A, '答え')).not.toContain('使った道具 (ハーネスから)');
  });

  it('runStaged は直前の ③ の道具を ④ に渡す', async () => {
    const prompts: string[] = [];
    const ask: Ask = async (p) => { prompts.push(p); return p.includes('見立て') ? json(A) : json({ done: true, missing: [] }); };
    await runStaged('<<依頼>>', { ask, run: async () => '答え', toolsOfLastRun: () => ['検索中...'], now: clock().now });
    expect(prompts[1]).toContain('- 検索中...');
  });

  it('★ 12-16 問い 2: 添付の中身は確かめから見えない → 中身の条件は満たしたとみなす (作り直しの空回りを防ぐ)', () => {
    expect(buildCheckPrompt('x', A, '7 枚のスライドを添付しました')).toMatch(/添付の中身はここには見えません/);
  });
});

describe('★ 12-18 案 A: ① をやめ、前提の決まりを ③ の指示へ・④ は決まった条件で確かめる', () => {
  it('① を呼ばない。③ は元の依頼で始まり、前提の決まりを後ろに足す', async () => {
    const runs: string[] = [];
    const asked: string[] = [];
    const ask: Ask = async (p) => { asked.push(p); return json({ done: true, missing: [] }); };
    const r = await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); return '答え1'; }, now: clock().now, assess: false });
    expect(asked.some((p) => p.includes('「見立て」係'))).toBe(false);
    expect(runs[0].startsWith('<<依頼>>')).toBe(true);
    expect(runs[0]).toBe(appendPremise('<<依頼>>'));
    expect(runs[0]).toMatch(/あるかを確かめ/);
    expect(r.answer).toBe('答え1');
    expect(r.assessment).toBeNull();
    expect(r.lines.map((l) => `${l.stage}${l.attempt ?? ''}:${l.ok}`)).toEqual(['run1:true', 'check1:true']);
  });

  it('④ は決まった条件 (FIXED_DONE_WHEN) で確かめ、足りなければ ③ を 1 回やり直す', async () => {
    const runs: string[] = [];
    const asked: string[] = [];
    const ask: Ask = async (p) => { asked.push(p); return json({ done: false, missing: ['根拠の無い言い切り'] }); };
    const r = await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); return `答え${runs.length}`; }, now: clock().now, assess: false });
    for (const c of FIXED_DONE_WHEN) expect(asked[0]).toContain(c);
    expect(runs).toHaveLength(2);
    expect(runs[1].startsWith(runs[0])).toBe(true);
    expect(r.answer).toBe('答え2');
    expect(r.lines.map((l) => `${l.stage}${l.attempt ?? ''}`)).toEqual(['run1', 'check1', 'run2', 'check2']);
  });

  it('枠は見立て無しの枠 (unknownMs) から ④ の分を引いた時間', async () => {
    const budgets: number[] = [];
    const ask: Ask = async () => json({ done: true, missing: [] });
    await runStaged('<<依頼>>', { ask, run: async (_p, b) => { budgets.push(b); return '答え'; }, now: clock().now, assess: false });
    expect(budgets).toEqual([DEFAULT_LIMITS.unknownMs - DEFAULT_LIMITS.checkMs]);
  });
});

describe('runStaged', () => {
  it('済みなら ③ は 1 回', async () => {
    const runs: string[] = [];
    const ask: Ask = async (p) => (p.includes('見立て') ? json(A) : json({ done: true, missing: [] }));
    const r = await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); return '答え1'; }, now: clock().now });
    expect(runs).toHaveLength(1);
    expect(r.answer).toBe('答え1');
    expect(r.lines.map((l) => `${l.stage}${l.attempt ?? ''}:${l.ok}`)).toEqual(['assess:true', 'run1:true', 'check1:true']);
  });

  it('足りなければ ③ を 1 回だけやり直す (足りない所と前の答えを後ろに足す)。2 回目も足りなくても 3 回目は無い', async () => {
    const runs: string[] = [];
    const ask: Ask = async (p) => (p.includes('見立て') ? json(A) : json({ done: false, missing: ['できることを添える'] }));
    const r = await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); return `答え${runs.length}`; }, now: clock().now });
    expect(runs).toHaveLength(2);
    expect(runs[1].startsWith(runs[0])).toBe(true);   // 前を変えない
    expect(runs[1]).toContain('できることを添える');
    expect(runs[1]).toContain('答え1');
    expect(r.answer).toBe('答え2');
    expect(r.lines.map((l) => `${l.stage}${l.attempt ?? ''}`)).toEqual(['assess', 'run1', 'check1', 'run2', 'check2']);
  });

  it('★ ① が失敗したら見立て無しで ③ (今の v2 と同じ依頼)・④ は飛ばす', async () => {
    const runs: string[] = [];
    const ask: Ask = async () => { throw new Error('20 秒で返らなかった'); };
    const r = await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); return '答え'; }, now: clock().now });
    expect(runs).toEqual(['<<依頼>>']);
    expect(r.answer).toBe('答え');
    expect(r.lines[0]).toMatchObject({ stage: 'assess', ok: false, note: expect.stringMatching(/見立て無し/) });
    expect(r.lines.some((l) => l.stage === 'check')).toBe(false);
  });

  it('① の形が読めなければ見立て無し', async () => {
    const runs: string[] = [];
    const ask: Ask = async () => ({ text: 'すみません', usage: null });
    await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); return '答え'; }, now: clock().now });
    expect(runs).toEqual(['<<依頼>>']);
  });

  it('★ ④ が失敗したら ③ の答えを出し、「確かめていない」と記録', async () => {
    const ask: Ask = async (p) => { if (p.includes('見立て')) return json(A); throw new Error('boom'); };
    const r = await runStaged('<<依頼>>', { ask, run: async () => '答え', now: clock().now });
    expect(r.answer).toBe('答え');
    expect(r.lines.at(-1)).toMatchObject({ stage: 'check', ok: false, note: expect.stringMatching(/確かめていない/) });
  });

  it('★ 残りが 60 秒を切っていたら作り直さない (240 秒の枠)', async () => {
    const c = clock();
    const runs: string[] = [];
    const ask: Ask = async (p) => (p.includes('見立て') ? json(A) : json({ done: false, missing: ['x'] }));
    const r = await runStaged('<<依頼>>', { ask, run: async (p) => { runs.push(p); c.advance(200_000); return '答え'; }, now: c.now });
    expect(runs).toHaveLength(1);
    expect(r.lines.at(-1)).toMatchObject({ stage: 'run', attempt: 2, ok: false, note: expect.stringMatching(/時間が足りない/) });
  });

  it('作り直しが失敗 (null) したら前の答えを出す', async () => {
    let n = 0;
    const ask: Ask = async (p) => (p.includes('見立て') ? json(A) : json({ done: false, missing: ['x'] }));
    const r = await runStaged('<<依頼>>', { ask, run: async () => (++n === 1 ? '答え1' : null), now: clock().now });
    expect(r.answer).toBe('答え1');
  });

  it('③ が答えを返さなければ ④ は呼ばない', async () => {
    let asks = 0;
    const ask: Ask = async () => { asks++; return json(A); };
    const r = await runStaged('<<依頼>>', { ask, run: async () => null, now: clock().now });
    expect(r.answer).toBeNull();
    expect(asks).toBe(1);
  });

  describe('★ 12-16 21:41 小野さん「A」: 枠は見立ての見込みで変える (道具 0〜1 回 120 秒・多い 360 秒・見立て無し 240 秒)', () => {
    it('budgetFor', () => {
      expect(budgetFor({ ...A, steps: '0' })).toBe(120_000);
      expect(budgetFor({ ...A, steps: '1' })).toBe(120_000);
      expect(budgetFor({ ...A, steps: 'many' })).toBe(360_000);
      expect(budgetFor(null)).toBe(240_000);
    });

    it('③ には残りから ④ の分を引いた時間を渡す', async () => {
      const c = clock();
      const budgets: number[] = [];
      const ask: Ask = async (p) => { if (p.includes('見立て')) { c.advance(10_000); return json({ ...A, steps: 'many' }); } return json({ done: true, missing: [] }); };
      await runStaged('<<依頼>>', { ask, run: async (_p, ms) => { budgets.push(ms); return '答え'; }, now: c.now });
      expect(budgets).toEqual([360_000 - 10_000 - DEFAULT_LIMITS.checkMs]);
    });

    it('★ ③ が時間切れなら答えなし・timedOut・④ は呼ばない', async () => {
      let asks = 0;
      const ask: Ask = async () => { asks++; return json(A); };
      const r = await runStaged('<<依頼>>', { ask, run: async () => ({ answer: null, timedOut: true }), now: clock().now });
      expect(r).toMatchObject({ answer: null, timedOut: true });
      expect(asks).toBe(1);
      expect(r.lines.at(-1)).toMatchObject({ stage: 'run', ok: false, note: expect.stringMatching(/時間切れ/) });
    });

    it('作り直しの ③ が時間切れなら前の答えを出す', async () => {
      let n = 0;
      const ask: Ask = async (p) => (p.includes('見立て') ? json(A) : json({ done: false, missing: ['x'] }));
      const r = await runStaged('<<依頼>>', { ask, run: async () => (++n === 1 ? '答え1' : { answer: null, timedOut: true }), now: clock().now });
      expect(r.answer).toBe('答え1');
      expect(r.timedOut).toBe(false);
    });
  });
});
