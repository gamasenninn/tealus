/**
 * 境界をずらす割合 (12-17 小野さん「各詳細画面の境界を VS Code のようにスライドできるかな」、docs/19 §3)。
 * 割合は「左 (上) の取り分」0〜1。しまう場所は localStorage の monitor. で始まる鍵 (機械ごと・壁の画面ごと)。
 * null = 人がまだ動かしていない (CSS の既定の割合のまま)
 */
export const clampRatio = (r: number, min: number, max: number): number => Math.min(max, Math.max(min, r));

export function loadRatio(key: string, min: number, max: number): number | null {
  try {
    const v = localStorage.getItem(key);
    if (v === null || v.trim() === '') return null;   // ★ 見直し: Number('') は 0 = 最小になってしまう
    const n = Number(v);
    return Number.isFinite(n) ? clampRatio(n, min, max) : null;
  } catch { return null; }
}

export function saveRatio(key: string, r: number | null): void {
  try {
    if (r === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(Math.round(r * 1000) / 1000));
  } catch { /* しまえなくても動かす */ }
}

/** 指の位置 → 割合 (入れ物の始まり start・長さ size)。0〜1 に収める */
export function ratioFromPointer(pos: number, start: number, size: number): number {
  if (!(size > 0)) return 0;
  return Math.min(1, Math.max(0, (pos - start) / size));
}

export const SPLIT_COL = { key: 'monitor.split.col', fallback: 0.6, min: 0.25, max: 0.8 } as const;
export const SPLIT_ROW = { key: 'monitor.split.row', fallback: 0.5, min: 0.2, max: 0.8 } as const;

/** ★ 見直し 2: 割合を丸めずに grid の取り分にする (1% に丸めると 4K の壁の画面で約 38px ずつ飛ぶ) */
export function splitTemplate(r: number): string {
  const a = Math.round(r * 1000);
  return `minmax(0,${a}fr) 6px minmax(0,${1000 - a}fr)`;
}
