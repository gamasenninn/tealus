/**
 * 前のタグから上げる道をなぞった結果の判定 (製品評価 2、2026-12-03。release-checklist §3.5)
 * ★ 見るのは 3 つ: 1 回目に「前のタグに無かった migration」がちょうど流れた・件数の行が出た・2 回目は何も流れない
 */
import { judgeWalk } from '../upgradeWalkJudge.ts';

const NEW = ['053_rls.sql', '054_rls_side_tables_fast.sql', '055_rls_nobody_sees_nothing.sql'];
const first = [
  'Running migration: 053_rls.sql', '  Done: 053_rls.sql',
  'Running migration: 054_rls_side_tables_fast.sql', '  Done: 054_rls_side_tables_fast.sql',
  'Running migration: 055_rls_nobody_sees_nothing.sql', '  Done: 055_rls_nobody_sees_nothing.sql',
  '3 件の migration を適用しました。',
].join('\n');
const second = '適用済みです (未適用の migration はありません)';

describe('judgeWalk', () => {
  it('新しい分がちょうど流れ、2 回目は何も流れない → 通る', () => {
    expect(judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second })).toEqual({ ok: true, problems: [] });
  });

  it('★ 1 本足りない (流れなかった) → 名前を出して落とす', () => {
    const r = judgeWalk({ expectedNew: NEW, firstOutput: first.replace(/.*055.*\n/g, ''), secondOutput: second });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/055_rls_nobody_sees_nothing\.sql/);
  });

  it('★ 前のタグに入っていたものまで流れた (台帳がずれている) → 落とす', () => {
    const r = judgeWalk({ expectedNew: NEW, firstOutput: `Running migration: 052_tasks_shared.sql\n${first}`, secondOutput: second });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/052_tasks_shared\.sql/);
  });

  it('★ 件数の行が数と合わない・無い → 落とす', () => {
    expect(judgeWalk({ expectedNew: NEW, firstOutput: first.replace('3 件', '2 件'), secondOutput: second }).ok).toBe(false);
    expect(judgeWalk({ expectedNew: NEW, firstOutput: first.replace(/3 件.*/, ''), secondOutput: second }).ok).toBe(false);
  });

  it('★ 2 回目にまた流れた → 落とす', () => {
    const r = judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: 'Running migration: 055_rls_nobody_sees_nothing.sql' });
    expect(r.ok).toBe(false);
  });

  it('新しい migration が無い版: 1 回目から「適用済み」なら通る', () => {
    expect(judgeWalk({ expectedNew: [], firstOutput: second, secondOutput: second }).ok).toBe(true);
  });
});
