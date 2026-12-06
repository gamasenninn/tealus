/**
 * 写真・ファイルをまとめて別の部屋へ転送する・移す (2026-12-05 小野さん判断「案のまま」)。
 *
 * ★ それまでは 1 件ずつ「転送」→ 元を 1 件ずつ「削除」で、5 枚を移すのに 20 回の操作だった (11-29 の本番の記録)。
 * ★ 本体は変えない。今ある転送の口と削除の口を、古い順に 1 件ずつ呼ぶ。
 * ★ 単位は「投稿」。1 つの投稿に何枚も入っている束 (LINE から来た写真など) は、まとめて動く (バラせない)。
 * ★ 「移す」= 転送してから元を消す。消せるのは自分の投稿だけ (本体の決まり)。消せない投稿は転送だけして元を残す。
 * ★ 途中で失敗したら、そこで止める。済んだ分は取り消さない (どこまで済んだかを返す)。
 */
export interface BulkItem {
  messageId: string;
  /** 投稿の時刻 (古い順に送るため) */
  createdAt: string;
  /** 自分の投稿か (消せるか) */
  own: boolean;
}

export interface BulkResult {
  /** 選んだ投稿の数 */
  total: number;
  /** 転送できた数 */
  forwarded: number;
  /** 元を消せた数 (移すのときだけ) */
  removed: number;
  /** 転送はしたが、自分の投稿でないので元を残した数 (移すのときだけ) */
  kept: number;
  /** 途中で止まったときの理由。最後まで済んだら無し */
  error?: string;
  /**
   * 転送まで済んだ投稿 (改善ループ 154)。途中で止まったとき、呼ぶ側はこれを選択から外して残りだけを選んだままにする
   * (以前は止まると選択が全部外れ、やり直すと済んだ分が二重に届いた)
   */
  doneIds: string[];
}

export interface BulkDeps {
  forward: (messageId: string) => Promise<unknown>;
  remove: (messageId: string) => Promise<unknown>;
  /** 1 件済むたびに呼ぶ (進み具合の表示) */
  onProgress?: (done: number, total: number) => void;
}

/** 同じ投稿を 1 回だけ・古い順に並べる (写真 1 枚ずつの一覧から、投稿の一覧を作る) */
export function uniqueOldestFirst(items: BulkItem[]): BulkItem[] {
  const seen = new Map<string, BulkItem>();
  for (const it of items) if (!seen.has(it.messageId)) seen.set(it.messageId, it);
  return [...seen.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function runBulkForward(items: BulkItem[], move: boolean, deps: BulkDeps): Promise<BulkResult> {
  const list = uniqueOldestFirst(items);
  const result: BulkResult = { total: list.length, forwarded: 0, removed: 0, kept: 0, doneIds: [] };
  for (const [i, it] of list.entries()) {
    try {
      await deps.forward(it.messageId);
      result.forwarded += 1;
      result.doneIds.push(it.messageId);   // 元を消せなくても転送は済んでいる (もう一度送ると二重になる)
    } catch (err) {
      result.error = `転送に失敗しました: ${reason(err)}`;
      return result;
    }
    if (move) {
      if (!it.own) result.kept += 1;
      else {
        try {
          await deps.remove(it.messageId);
          result.removed += 1;
        } catch (err) {
          // 転送は済んでいる。元が残ったことを伝えて止める (続けると、送り先にだけ増えていく)
          result.kept += 1;
          result.error = `転送はできましたが、元を消せませんでした: ${reason(err)}`;
          return result;
        }
      }
    }
    deps.onProgress?.(i + 1, list.length);
  }
  return result;
}

/** 結果を 1〜2 行の文にする */
export function bulkResultText(r: Omit<BulkResult, 'doneIds'>, move: boolean, roomName: string): string {
  const head = r.forwarded === r.total
    ? `${r.total} 件を「${roomName}」へ${move ? '移しました' : '転送しました'}`
    : `${r.total} 件中 ${r.forwarded} 件まで「${roomName}」へ転送しました`;
  const lines = [head];
  if (move && r.kept > 0 && !r.error) lines.push(`うち ${r.kept} 件は、自分の投稿でないので元を残しています`);
  if (move && r.kept > 0 && r.error) lines.push(`元が残っているものが ${r.kept} 件あります`);
  if (r.error) lines.push(r.error);
  return lines.join('。') + '。';
}
