/**
 * npm run push の段取りを決める (再評価の 1、2026-12-03。走らせるのは scripts/pushWatch.mts)
 *
 * 直す → 確かめ用の枝 (CI_BRANCH) に push → CI が緑 → 同じ commit を main へ進める (マージの commit は作らない)。
 * 赤なら main は進めない。GitHub の保護も「CI が緑の commit しか main に入れない」を管理者にも効かせる (.github/branch-protection.json)
 * ★ 本番は手元のファイル (C:\app\tealus) で動くので、CI の間も手元で動きは確かめられる (12-03 小野さん)
 */
export const CI_BRANCH = 'ci';

export interface PushPlan {
  /** 確かめ用の枝へ送る refspec (送らないなら null) */
  pushCi: string[] | null;
  /** CI が緑なら main を進めるか */
  promoteToMain: boolean;
  note: 'dry' | 'up-to-date' | null;
}

export function planPush(a: { dry: boolean; headSha: string; remoteMainSha: string | null }): PushPlan {
  if (a.dry) return { pushCi: null, promoteToMain: false, note: 'dry' };
  if (a.remoteMainSha === a.headSha) return { pushCi: null, promoteToMain: false, note: 'up-to-date' };
  return { pushCi: [`${a.headSha}:refs/heads/${CI_BRANCH}`], promoteToMain: true, note: null };   // ★ sha で送る (HEAD は送る間に動きうる)
}

/**
 * main へ送る refspec。★ CI が見た sha そのものを送る (HEAD ではない)。
 * 2026-12-03: CI を待つ間に手元で次の commit を作ったら、緑のあと HEAD (CI を通っていない commit) を送ろうとして保護に断られた
 */
export function promoteRefspec(ciSha: string): string {
  return `${ciSha}:refs/heads/main`;
}

/**
 * main へ進めるのを GitHub の保護に断られたのが、「CI の結果をまだ数え終えていない」間合いのせいか
 * (2026-12-03: 緑と出た直後に進めると GH006 で断られ、数十秒後に同じ push を打つと通った)。
 * ★ main が先に進んでいた (non-fast-forward) は打ち直しても通らないので false
 */
export function isProtectionRace(stderr: string): boolean {
  return /GH006|protected branch hook declined/.test(stderr) && !/non-fast-forward/.test(stderr);
}
