/**
 * npm run push の段取り (再評価の 1、2026-12-03 小野さん「この流れでよい」)
 * ★ 直す → 確かめ用の枝 (ci) に push → CI が緑 → 同じ commit を main へ進める。赤なら main は進めない
 * ★ 以前は main に直接 push してから CI を見ていたので、赤い commit が main に入った (12-03 の 13aad65c)
 */
import { planPush, CI_BRANCH } from '../pushPlan.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

describe('planPush', () => {
  it('★ 新しい commit: まず確かめ用の枝へ、main へは CI が緑になってから', () => {
    expect(planPush({ dry: false, headSha: A, remoteMainSha: B })).toEqual({
      pushCi: [`HEAD:refs/heads/${CI_BRANCH}`], promoteToMain: true, note: null,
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
