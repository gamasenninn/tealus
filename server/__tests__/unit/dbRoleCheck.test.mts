/**
 * 起動時に DB の口座の権限を確かめる (2026-12-03 見直し A-2、docs/17 §3.1)
 * ★ RLS_CONTEXT=1 なのに本体用の口座が全権 (superuser か BYPASSRLS) だと、RLS は全部素通りになり、何も落ちない (3-27〜12-02 と同じ形)。
 *   逆に、人のいない仕事の口座が素通りできないと、トリガー・文字起こしが黙って 0 行になる
 */
import { judgeDbRoles } from '../../src/services/dbRoleCheck.mts';

const plain = { rolsuper: false, rolbypassrls: false };
const bypass = { rolsuper: false, rolbypassrls: true };
const superu = { rolsuper: true, rolbypassrls: false };

describe('judgeDbRoles', () => {
  it('正しい組 (本体用は素通りできない・人のいない仕事用は素通りできる) なら何も言わない', () => {
    expect(judgeDbRoles({ app: plain, system: bypass })).toEqual([]);
    expect(judgeDbRoles({ app: plain, system: superu })).toEqual([]);
  });

  it('★ 本体用の口座が素通りできると、RLS が効いていないと言う', () => {
    expect(judgeDbRoles({ app: bypass, system: bypass })[0]).toMatch(/本体用の口座.*RLS が効いていません/);
    expect(judgeDbRoles({ app: superu, system: bypass })[0]).toMatch(/本体用の口座/);
  });

  it('★ 人のいない仕事の口座が素通りできないと言う', () => {
    expect(judgeDbRoles({ app: plain, system: plain })[0]).toMatch(/人のいない仕事の口座/);
  });

  it('★ 口座が見つからない・つながらないときも言う', () => {
    expect(judgeDbRoles({ app: null, system: bypass })[0]).toMatch(/本体用の口座.*確かめられません/);
    expect(judgeDbRoles({ app: plain, system: null })[0]).toMatch(/人のいない仕事の口座.*確かめられません/);
  });
});
