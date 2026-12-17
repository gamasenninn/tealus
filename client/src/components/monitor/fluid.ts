/**
 * docs/19 背景の流体 (案 v5 の canvas を移した)。投稿が届くとその部屋の色の滴が下から上がる。
 * ★ 滴は 40 で切る (§7 出しっぱなしで重くならないこと)。作り物の滴は足さない (§9。はじめの数個は部屋の色で置くだけ)
 */
import { hex } from './wordGraph';

export const MAX_BLOBS = 40;

export interface Fluid { add(color: string, big?: boolean): void; destroy(): void }

export function createFluid(canvas: HTMLCanvasElement, reducedMotion = false): Fluid {
  const fx = canvas.getContext('2d');
  let FW = 0, FH = 0, raf = 0, dead = false;
  const blobs: Array<{ x: number; y: number; r: number; vx: number; vy: number; c: string; life: number }> = [];
  const resize = () => {
    const r = canvas.getBoundingClientRect(); const d = window.devicePixelRatio || 1;
    canvas.width = r.width * d; canvas.height = r.height * d; fx?.setTransform(d, 0, 0, d, 0, 0);
    FW = r.width; FH = r.height;
  };
  resize();
  window.addEventListener('resize', resize);
  const draw = (t: number) => {
    if (dead) return;
    raf = requestAnimationFrame(draw);
    if (!fx) return;
    fx.clearRect(0, 0, FW, FH);
    for (const b of blobs) {
      if (!reducedMotion) { b.x += b.vx + Math.sin(t / 2400 + b.r) * 0.3; b.y += b.vy; }
      b.life -= 0.0009;
      if (b.y < -150) { b.y = FH + 100; b.x = Math.random() * FW; }
      const g = fx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
      g.addColorStop(0, hex(b.c, 0.55 * Math.max(0, b.life))); g.addColorStop(1, hex(b.c, 0));
      fx.fillStyle = g; fx.beginPath(); fx.arc(b.x, b.y, b.r, 0, Math.PI * 2); fx.fill();
    }
    for (let k = blobs.length - 1; k >= 0; k--) if (blobs[k].life <= 0) blobs.splice(k, 1);
  };
  raf = requestAnimationFrame(draw);
  return {
    add(color, big = false) {
      blobs.push({ x: Math.random() * FW, y: reducedMotion ? Math.random() * FH : FH + 60, r: big ? 120 : 70 + Math.random() * 60, vx: (Math.random() - 0.5) * 0.4, vy: -(0.25 + Math.random() * 0.5), c: color, life: 1 });
      if (blobs.length > MAX_BLOBS) blobs.shift();
    },
    destroy() { dead = true; cancelAnimationFrame(raf); window.removeEventListener('resize', resize); },
  };
}
