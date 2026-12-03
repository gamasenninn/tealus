/**
 * 前のタグから上げる道をなぞった結果を判定する (製品評価 2、2026-12-03。docs/release-checklist.md §3.5)。
 * 走らせる側は scripts/upgradeWalk.mts。ここは文字だけを見る (テストしやすいよう Docker や pg に触らない)
 *
 * 見るのは 3 つ:
 *  1. 1 回目に流れた migration が「前のタグに無かったもの」とちょうど同じ (足りない・余計がない)
 *  2. 件数の行「N 件の migration を適用しました。」の N が合う (0 本なら「適用済みです」)
 *  3. 2 回目は何も流れない
 */
export interface WalkInput {
  expectedNew: string[];   // 前のタグに無く、いまの main にある migration のファイル名
  firstOutput: string;     // いまの main の migrate の 1 回目の出力
  secondOutput: string;    // 2 回目の出力
  /** ★ 再評価の 3: 前のタグの DB に入れた行の数 (表ごと) と、上げた後の数。両方あれば突き合わせる */
  seedBefore?: Record<string, number>;
  seedAfter?: Record<string, number>;
  /** ★ 再評価の 3: 上げた後に起動して /api/health の status (0 = 返事なし)。null・無し = 起動は見ていない */
  health?: number | null;
}

const RAN = /^Running migration: (\S+)/gm;
const ALREADY = '適用済みです';

function ranFiles(out: string): string[] {
  return [...out.matchAll(RAN)].map((m) => m[1]);
}

export function judgeWalk({ expectedNew, firstOutput, secondOutput, seedBefore, seedAfter, health }: WalkInput): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const ran = ranFiles(firstOutput);
  for (const f of expectedNew) if (!ran.includes(f)) problems.push(`流れなかった: ${f}`);
  for (const f of ran) if (!expectedNew.includes(f)) problems.push(`前のタグに入っていたのに流れた (台帳のずれ?): ${f}`);

  if (expectedNew.length === 0) {
    if (!firstOutput.includes(ALREADY)) problems.push(`新しい migration が無いのに「${ALREADY}」が出ない`);
  } else if (!firstOutput.includes(`${expectedNew.length} 件の migration を適用しました。`)) {
    problems.push(`件数の行「${expectedNew.length} 件の migration を適用しました。」が出ない`);
  }

  const again = ranFiles(secondOutput);
  if (again.length > 0) problems.push(`2 回目にまた流れた: ${again.join(', ')}`);
  else if (!secondOutput.includes(ALREADY)) problems.push(`2 回目に「${ALREADY}」が出ない`);

  if (seedBefore) {
    for (const [table, n] of Object.entries(seedBefore)) {
      const after = seedAfter?.[table];
      if (after === undefined) problems.push(`上げた後に ${table} を数えられない`);
      else if (after !== n) problems.push(`上げた後に ${table} の行が ${n} → ${after} に変わった`);
    }
  }
  if (health !== undefined && health !== null && health !== 200) {
    problems.push(`上げた後の起動: /api/health が ${health === 0 ? '返事なし' : health}`);
  }

  return { ok: problems.length === 0, problems };
}
