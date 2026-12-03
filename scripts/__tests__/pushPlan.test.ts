/**
 * npm run push の段取り (再評価の 1、2026-12-03 小野さん「この流れでよい」)
 * ★ 直す → 確かめ用の枝 (ci) に push → CI が緑 → 同じ commit を main へ進める。赤なら main は進めない
 * ★ 以前は main に直接 push してから CI を見ていたので、赤い commit が main に入った (12-03 の 13aad65c)
 */
import { planPush, CI_BRANCH, isProtectionRace, promoteRefspec } from '../pushPlan.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

describe('planPush', () => {
  it('★ 新しい commit: まず確かめ用の枝へ、main へは CI が緑になってから', () => {
    expect(planPush({ dry: false, headSha: A, remoteMainSha: B })).toEqual({
      pushCi: [`${A}:refs/heads/${CI_BRANCH}`], promoteToMain: true, note: null,
    });
  });

  it('★ --dry は何も push せず、いまの HEAD の CI だけ見る', () => {
    expect(planPush({ dry: true, headSha: A, remoteMainSha: B })).toEqual({ pushCi: null, promoteToMain: false, note: 'dry' });
  });

  it('main がもう HEAD と同じ (送るものが無い) なら push しない', () => {
    expect(planPush({ dry: false, headSha: A, remoteMainSha: A })).toEqual({ pushCi: null, promoteToMain: false, note: 'up-to-date' });
  });

  it('確かめ用の枝は main ではない (main に直接は送らない)', () => {
    expect(CI_BRANCH).not.toBe('main');
  });
});

describe('isProtectionRace', () => {
  // ★ 2026-12-03 13:1x: CI が緑と出た直後に main へ進めると、GitHub がまだ最後の結果を数えておらず断った (同じ push を数十秒後に打つと通った)
  it('★ 保護に断られた (GH006・protected branch hook declined) なら、少し待って打ち直す', () => {
    expect(isProtectionRace('remote: error: GH006: Protected branch update failed for refs/heads/main.\n ! [remote rejected]   HEAD -> main (protected branch hook declined)')).toBe(true);
  });

  it('main が先に進んでいた (non-fast-forward) は打ち直しても通らないので、打ち直さない', () => {
    expect(isProtectionRace(' ! [rejected]        HEAD -> main (non-fast-forward)')).toBe(false);
    expect(isProtectionRace('fatal: unable to access')).toBe(false);
  });
});

describe('promoteRefspec', () => {
  // ★ 2026-12-03 20:2x: CI を待っている間に手元で次の commit を作ったら、緑になったあと HEAD (= CI を通っていない新しい commit) を
  //   main へ送ろうとして GitHub に断られた (保護が守った)。main へ送るのは CI が見た sha そのもの
  it('★ main へは CI が見た sha を送る (HEAD ではない)', () => {
    expect(promoteRefspec(A)).toBe(`${A}:refs/heads/main`);
    expect(promoteRefspec(A)).not.toMatch(/^HEAD/);
  });
});
