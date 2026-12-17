/**
 * 境界の取っ手 (VS Code の境界のように引っぱってずらす。docs/19 §3)。
 * - vertical = 左右を分ける縦の線 (横に動く)、horizontal = 上下を分ける横の線 (縦に動く)
 * - 引っぱる・矢印キー (2% ずつ)・2 回押しで既定に戻す (onChange(null))
 * - 動かすたびに onActivity (会話の窓・詳細の 60 秒の自動で閉じるを延ばす)
 * - 引っぱっている間だけ window に聞き手を置き、離したら・外したら外す (出しっぱなしで溜めない)
 */
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { clampRatio, ratioFromPointer } from './splitLogic';

interface Props {
  orientation: 'vertical' | 'horizontal';
  containerRef: RefObject<HTMLElement | null>;
  value: number | null;
  fallback: number;
  min: number;
  max: number;
  /** 動いている間の割合 (1 コマに 1 回に間引く) */
  onChange: (r: number | null) => void;
  /** ★ 見直し 4: しまう (localStorage) のは離したとき・矢印・2 回押しのときだけ */
  onCommit?: (r: number | null) => void;
  onActivity?: () => void;
  label: string;
}

const STEP = 0.02;

const nextFrame: (cb: () => void) => number = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
  ? (cb) => window.requestAnimationFrame(cb)
  : (cb) => window.setTimeout(cb, 16) as unknown as number;
const cancelFrame = (id: number) => {
  if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id);
  window.clearTimeout(id);
};

export function Splitter({ orientation, containerRef, value, fallback, min, max, onChange, onCommit, onActivity, label }: Props) {
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanup.current?.(); }, []);
  const cur = value ?? fallback;
  const vertical = orientation === 'vertical';

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;   // ★ 見直し 3: 右クリック (メニュー) などでは始めない
    const box = containerRef.current;
    if (!box) return;
    e.preventDefault();
    cleanup.current?.();
    let latest: number | null = null;
    let frame: number | null = null;
    const flush = () => { frame = null; if (latest !== null) onChange(latest); };
    const at = (ev: PointerEvent) => {
      const r = box.getBoundingClientRect();
      const raw = vertical ? ratioFromPointer(ev.clientX, r.left, r.width) : ratioFromPointer(ev.clientY, r.top, r.height);
      return clampRatio(raw, min, max);
    };
    const move = (ev: PointerEvent) => {
      // ★ 見直し 3: ボタンが離れているのに move が来た = pointerup を取りこぼした (Alt+Tab など)。ここで終える
      if (ev.buttons === 0) { finish(); return; }
      latest = at(ev);
      onActivity?.();
      if (frame === null) frame = nextFrame(flush);   // ★ 見直し 4: 描き直しは 1 コマに 1 回
    };
    const finish = () => {
      if (frame !== null) { cancelFrame(frame); frame = null; }
      const last = latest;
      cleanup.current?.();
      if (last !== null) { onChange(last); onCommit?.(last); }
    };
    const up = (ev: PointerEvent) => {
      if (Number.isFinite(ev.clientX) && (ev.clientX !== 0 || ev.clientY !== 0)) latest = at(ev);
      finish();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);   // ★ 見直し 3: 窓が外れたら終える
    document.body.style.cursor = vertical ? 'col-resize' : 'row-resize';
    document.body.classList.add('monitor-dragging');
    cleanup.current = () => {
      if (frame !== null) { cancelFrame(frame); frame = null; }
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      document.body.style.cursor = '';
      document.body.classList.remove('monitor-dragging');
      cleanup.current = null;
    };
    onActivity?.();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const dec = vertical ? 'ArrowLeft' : 'ArrowUp';
    const inc = vertical ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== dec && e.key !== inc) return;
    e.preventDefault();
    e.stopPropagation();   // ↑↓ は会話の窓の行の移り (MonitorPage の keydown) に渡さない
    const next = clampRatio(Math.round((cur + (e.key === inc ? STEP : -STEP)) * 1000) / 1000, min, max);
    onChange(next);
    onCommit?.(next);
    onActivity?.();
  };

  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuenow={Math.round(cur * 100)}
      aria-valuemin={Math.round(min * 100)}
      aria-valuemax={Math.round(max * 100)}
      tabIndex={0}
      title={`${label} (引っぱってずらす・2 回押しで元に戻す)`}
      className={`splitter ${vertical ? 'v' : 'h'}`}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => { onChange(null); onCommit?.(null); onActivity?.(); }}
    />
  );
}
