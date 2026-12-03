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
  return { pushCi: [`HEAD:refs/heads/${CI_BRANCH}`], promoteToMain: true, note: null };
}
