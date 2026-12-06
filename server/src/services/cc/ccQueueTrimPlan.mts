/**
 * 受け箱 (cc-queue) の古い便を片付ける (2026-12-06、小野さん判断: 自動にはせず、人が手で流す。scripts/ccQueueTrim.mts)。
 *
 * ★ 本体は読み込まない (本体の動きは変えない)。本体が自分でやる切り詰めは ccQueue.mts の「2,000 行を超えたら新しい 1,600 行を残す」だけ。
 *   それは行数の上限で、日付では消さない (便の少ない班の受け箱には 5 月の便が残っていた)
 * ★ 消してよいのは、次が全部そろった行だけ:
 *   - days 日より前の便
 *   - その班が読み終えた位置 (.last_processed-<班>) より前
 *   - 新しい keepNewest 件に入らない
 *   読み終えた位置が分からない受け箱 (印が無い・印の便が受け箱に無い) は 1 行も消さない。読めない行・日付の無い行も残す
 * ★ なぜ読み終えた位置を守るか: 別の PC の班が「この便より後を」と言ったとき、その便が受け箱に無いと、
 *   本体は残りを全部送り直す (routes/ccQueue.mts の backlogSince)
 */
import fs from 'node:fs';

export interface TrimOptions {
  /** 今 (ms)。テストで決める */
  now: number;
  /** この日数より前の便が対象 */
  days: number;
  /** 新しいほうからこの件数は、古くても残す */
  keepNewest: number;
  /** その班が読み終えた便の id。印が無ければ null */
  watermarkId: string | null;
}

export interface TrimPlan {
  keep: string[];
  drop: string[];
  /** 1 行も消さないと決めた理由 (消せるときは null) */
  reason: string | null;
}

/** 行から id と日時 (ms) を読む。読めなければ null */
function parseLine(line: string): { id: string | null; at: number | null } | null {
  try {
    const o = JSON.parse(line) as { id?: unknown; created_at?: unknown };
    const at = typeof o.created_at === 'string' ? Date.parse(o.created_at) : NaN;
    return { id: typeof o.id === 'string' ? o.id : null, at: Number.isFinite(at) ? at : null };
  } catch {
    return null;
  }
}

export function planTrim(lines: string[], opts: TrimOptions): TrimPlan {
  const nothing = (reason: string | null): TrimPlan => ({ keep: lines, drop: [], reason });
  if (!opts.watermarkId) return nothing('読み終えた位置の印が無い');
  const parsed = lines.map(parseLine);
  // 同じ id が 2 回あっても、手前のほうで止める (残す側に倒す)
  const mark = parsed.findIndex((p) => p?.id === opts.watermarkId);
  if (mark < 0) return nothing('読み終えた位置の便が受け箱に無い');
  const cutoff = opts.now - opts.days * 24 * 60 * 60 * 1000;
  const lastDroppable = Math.min(mark, lines.length - opts.keepNewest);   // この番号より前だけが対象
  const keep: string[] = [];
  const drop: string[] = [];
  lines.forEach((l, i) => {
    const at = parsed[i]?.at ?? null;
    if (i < lastDroppable && at !== null && at < cutoff) drop.push(l);
    else keep.push(l);
  });
  return drop.length === 0 ? nothing(null) : { keep, drop, reason: null };
}

export interface TrimResult { total: number; dropped: number; reason: string | null }

/**
 * 受け箱 1 つを片付ける。残す行だけを書いた別のファイルを作り、名前を付け替える (途中で落ちても元が残る)。
 * ★ 本体は動いたままなので、読んでから付け替えるまでのあいだに便が足されることがある。
 *   付け替える直前に元の大きさを見直し、増えていた分を写してから付け替える (hooks.afterRead はその確かめ用)
 */
export function trimFile(filePath: string, opts: TrimOptions, hooks: { afterRead?: () => void } = {}): TrimResult {
  const original = fs.readFileSync(filePath);
  hooks.afterRead?.();
  const lines = original.toString('utf8').split('\n').filter((l) => l !== '');
  const plan = planTrim(lines, opts);
  if (plan.drop.length === 0) return { total: lines.length, dropped: 0, reason: plan.reason };
  const tmp = `${filePath}.trim-tmp`;
  try {
    fs.writeFileSync(tmp, plan.keep.join('\n') + '\n');
    const sizeNow = fs.statSync(filePath).size;
    if (sizeNow > original.length) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const added = Buffer.alloc(sizeNow - original.length);
        fs.readSync(fd, added, 0, added.length, original.length);
        fs.appendFileSync(tmp, added);
      } finally { fs.closeSync(fd); }
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* noop */ }
    throw err;
  }
  return { total: lines.length, dropped: plan.drop.length, reason: null };
}
