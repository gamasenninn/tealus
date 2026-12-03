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

  // ★ 再評価の 3 (2026-12-03): 空の DB では「データがあると落ちる migration」を拾えない。前のタグの DB に行を入れてから上げ、残っているかを見る
  it('★ 入れておいた行が、上げた後も同じ数だけ残っている → 通る', () => {
    const seed = { users: 2, rooms: 1, room_members: 2, messages: 2 };
    expect(judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second, seedBefore: seed, seedAfter: { ...seed } }).ok).toBe(true);
  });

  it('★ 上げた後に行が減っていた・数えられなかった → 表の名前を出して落とす', () => {
    const r = judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second,
      seedBefore: { users: 2, messages: 2 }, seedAfter: { users: 2, messages: 0 } });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/messages/);
    const r2 = judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second,
      seedBefore: { users: 2 }, seedAfter: {} });
    expect(r2.ok).toBe(false);
  });

  it('★ 起動を見たとき: /api/health が 200 でなければ落とす。見ていない (null) なら判定に入れない', () => {
    expect(judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second, health: 200 }).ok).toBe(true);
    expect(judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second, health: null }).ok).toBe(true);
    const r = judgeWalk({ expectedNew: NEW, firstOutput: first, secondOutput: second, health: 0 });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/起動/);
  });
});
