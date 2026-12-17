/**
 * docs/19 §3.1 言葉のつながりの図 (案 v5 の canvas を移した。グラフのライブラリは足さない §6.3)。
 * ★ 図は見る人で削らず、いつも辞書の全体を描く (12-17 小野さん)。人によって変わるのは光る言葉だけ。
 * ★ 辞書の文字は外のファイルから来るので、HTML に組み立てない (札は textContent で作る)
 */
import type { MonitorLink, MonitorTerm } from './monitorLogic';

export const KIND_STYLE: Record<string, { c: string; name: string }> = {
  organization: { c: '#00B4A0', name: '会社・お店' },
  role: { c: '#f2b84b', name: '人・役目' },
  location: { c: '#7fb7ff', name: '場所' },
  polyseme: { c: '#ef6461', name: '取り違えやすい言葉' },
  protocol: { c: '#c79bff', name: '決まり' },
  'shared-kernel': { c: '#3ccf8e', name: '共通の土台' },
};
const OTHER = { c: '#9aa7ab', name: 'そのほか' };
export const kindStyle = (k: string) => KIND_STYLE[k] ?? OTHER;

export const hex = (h: string, a: number | string) => { const n = parseInt(h.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface GNode { id: string; kind: string; ki: number; deg: number; x: number; y: number; vx: number; vy: number; r: number; heat: number; hot: boolean }

export interface WordGraphOptions {
  wrap: HTMLElement;
  canvas: HTMLCanvasElement;
  panel: HTMLElement;
  resetBtn: HTMLElement;
  terms: readonly MonitorTerm[];
  links: readonly MonitorLink[];
  /** 画面全体の倍率 (大きい壁) */
  scale: () => number;
  onSelect: (termId: string | null) => void;
  onHot: (count: number) => void;
  /** 選んだ言葉の札に出す「左の流れに N 行」 */
  rowsFor: (termId: string) => number;
  reducedMotion?: boolean;
}

export interface WordGraph {
  ignite(termId: string): void;
  markHot(termId: string): void;
  select(termId: string | null): void;
  setRowTerms(termIds: readonly string[]): void;
  resetView(): void;
  selected(): string | null;
  refreshPanel(): void;
  destroy(): void;
}

export function createWordGraph(o: WordGraphOptions): WordGraph {
  const { wrap, canvas: cv, panel, resetBtn } = o;
  const cx = cv.getContext('2d');
  const kinds = [...new Set([...Object.keys(KIND_STYLE), ...o.terms.map((t) => t.kind)])];
  const N: GNode[] = o.terms.map((t) => ({ id: t.id, kind: t.kind, ki: kinds.indexOf(t.kind), deg: 0, x: 0, y: 0, vx: 0, vy: 0, r: 0, heat: 0, hot: false }));
  const idx = new Map(N.map((n, i) => [n.id, i]));
  const L: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (const l of o.links) {
    const a = idx.get(l.s), b = idx.get(l.t);
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key); L.push([a, b]); N[a].deg++; N[b].deg++;
  }
  const nb: number[][] = N.map(() => []);
  L.forEach(([a, b]) => { nb[a].push(b); nb[b].push(a); });

  // ---- 並べる (はじめに 1 回だけ) ----
  N.forEach((n) => {
    const a = (n.ki / kinds.length) * Math.PI * 2 + Math.random() * 0.9, r = 120 + Math.random() * 260 - Math.min(n.deg, 40) * 3;
    n.x = Math.cos(a) * r; n.y = Math.sin(a) * r; n.r = 2.2 + Math.sqrt(n.deg) * 1.35;
  });
  const step = (alpha: number) => {
    for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
      const a = N[i], b = N[j]; const dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy + 0.01; if (d2 > 250000) continue;
      const f = 1100 * alpha / d2; a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
    }
    for (const [ia, ib] of L) {
      const a = N[ia], b = N[ib], dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) + 0.01, f = (d - 70) * 0.01 * alpha;
      a.vx += dx / d * f; a.vy += dy / d * f; b.vx -= dx / d * f; b.vy -= dy / d * f;
    }
    for (const n of N) { n.vx -= n.x * 0.0022 * alpha; n.vy -= n.y * 0.0022 * alpha; n.x += n.vx; n.y += n.vy; n.vx *= 0.6; n.vy *= 0.6; }
  };
  for (let k = 0; k < 320; k++) step(1 - k / 360);
  let RFIT = 1;
  {
    let mx = 0, my = 0; for (const n of N) { mx += n.x; my += n.y; } mx /= N.length || 1; my /= N.length || 1;
    for (const n of N) { n.x -= mx; n.y -= my; if (!isFinite(n.x) || !isFinite(n.y)) { n.x = 0; n.y = 0; } }
    const rs = N.map((n) => Math.hypot(n.x, n.y) + n.r * 2).sort((a, b) => a - b);
    RFIT = Math.max(1, rs[Math.floor(rs.length * 0.97)] || 1);
  }
  L.sort((p, q) => N[p[0]].ki - N[q[0]].ki);

  const glow = kinds.map((k) => {
    const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
    if (g) { const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32); gr.addColorStop(0, hex(kindStyle(k).c, 1)); gr.addColorStop(1, hex(kindStyle(k).c, 0)); g.fillStyle = gr; g.fillRect(0, 0, 64, 64); }
    return c;
  });
  const colBase = kinds.map((k) => hex(kindStyle(k).c, 0.07)), colDim = kinds.map((k) => hex(kindStyle(k).c, 0.03));
  const colDimDot = kinds.map((k) => hex(kindStyle(k).c, 0.25)), colMidDot = kinds.map((k) => hex(kindStyle(k).c, 0.5));
  const PX = new Float32Array(N.length), PY = new Float32Array(N.length), PR = new Float32Array(N.length);

  // ---- 状態 ----
  let W = 0, H = 0, ox = 0, oy = 0, zoomFit = 1, zoom = 0, AX = 1;
  let uz = 1, upx = 0, upy = 0, rot = 0, panX = 0, panY = 0;
  let sel: number | null = null, hover: number | null = null, selBox: { x: number; y: number } | null = null;
  let lastInput = 0, lastT = 0, hot = 0, raf = 0, dead = false;
  let hl = new Set<number>();
  const sparks: Array<{ a: number; b: number; p: number; ki: number }> = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };

  const measurePanel = () => {
    const pr = panel.getBoundingClientRect();
    selBox = pr.width && pr.width < W * 0.6 ? { x: (W - pr.width - 10 * o.scale()) / 2, y: oy } : null;
  };
  const refit = () => {
    const U = o.scale(), bot = 24 * U, top = 14 * U, availH = Math.max(40, H - top - bot);
    ox = W / 2; oy = top + availH / 2;
    AX = clamp(W / availH * 0.94, 1, 1.9);
    const z = Math.min(availH / 2, W / 2 / AX) * 0.97 / RFIT;
    zoomFit = isFinite(z) && z > 0 ? Math.max(0.02, z) : 1;
    if (sel !== null) measurePanel();
  };
  const size = () => {
    const r = wrap.getBoundingClientRect(); const w = r.width, h = r.height;
    if (!(w >= 2 && h >= 2) || !cx) return;
    W = w; H = h;
    const d = Math.max(0.5, Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(8.3e6 / (W * H))));
    const pw = Math.round(W * d), ph = Math.round(H * d);
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    cx.setTransform(pw / W, 0, 0, ph / H, 0, 0);
    refit();
  };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(size) : null;
  ro?.observe(wrap);
  const onVis = () => { if (!document.hidden) size(); };
  window.addEventListener('resize', size);
  document.addEventListener('visibilitychange', onVis);
  size();

  const wcache = new Map<string, number>();
  const textW = (font: string, s: string) => {
    const key = `${font}|${s}`; let w = wcache.get(key);
    if (w === undefined && cx) { w = cx.measureText(s).width; if (wcache.size > 4000) wcache.clear(); wcache.set(key, w); }
    return w ?? 0;
  };

  function draw(now: number) {
    if (dead) return;
    raf = requestAnimationFrame(draw);
    if (!cx) return;
    if (W < 2 || H < 2) { size(); return; }
    const U = o.scale();
    const k = clamp((now - lastT) / 16.667, 0.2, 3) || 1; lastT = now; const ease = 1 - Math.pow(0.92, k);
    // 3 分さわらなければ全体に戻す (壁の画面が寄ったまま・絞り込んだままにならない)
    if (now - lastInput > 180000 && (sel !== null || uz !== 1 || upx || upy)) { select(null); resetView(); }
    cx.clearRect(0, 0, W, H);
    const zf = zoomFit * uz; if (!(zoom > 0) || !isFinite(zoom)) zoom = zf;
    zoom += ((sel !== null ? zf * 2.2 : zf) - zoom) * ease;
    if (sel === null && !o.reducedMotion) rot += (hl.size ? 0.00012 : 0.00045) * k;
    const c = Math.cos(rot), s = Math.sin(rot);
    {
      let tx = upx, ty = upy;
      if (sel !== null) {
        const n = N[sel]; const sx = selBox ? selBox.x : ox, sy = selBox ? selBox.y : oy;
        tx = sx - ox - (n.x * c - n.y * s) * zoom * AX; ty = sy - oy - (n.x * s + n.y * c) * zoom;
      }
      panX += (tx - panX) * ease; panY += (ty - panY) * ease;
    }
    const bx = ox + panX, by = oy + panY, zr = clamp(zoom, 0.55, 6) * U;
    for (let i = 0; i < N.length; i++) { const n = N[i]; PX[i] = bx + (n.x * c - n.y * s) * zoom * AX; PY[i] = by + (n.x * s + n.y * c) * zoom; PR[i] = n.r * zr * (1 + n.heat * 0.9); }
    const focus = sel !== null ? new Set([sel, ...nb[sel]]) : null, hlOn = hl.size > 0;
    // 線
    let cur = '', curW = -1; const lw = 0.6 * U;
    const line = (ia: number, ib: number, st: string, w: number) => {
      if (st !== cur) { cx.strokeStyle = st; cur = st; } if (w !== curW) { cx.lineWidth = w; curW = w; }
      cx.beginPath(); cx.moveTo(PX[ia], PY[ia]); cx.lineTo(PX[ib], PY[ib]); cx.stroke();
    };
    for (const [ia, ib] of L) {
      const a = N[ia];
      if (focus) { if (ia !== sel && ib !== sel) line(ia, ib, colDim[a.ki], lw); continue; }
      if (hlOn && (hl.has(ia) || hl.has(ib))) continue;
      const heat = Math.max(a.heat, N[ib].heat);
      if (heat > 0) line(ia, ib, hex(kindStyle(a.kind).c, (0.07 + heat * 0.35).toFixed(3)), (0.6 + heat) * U);
      else line(ia, ib, hlOn ? colDim[a.ki] : colBase[a.ki], lw);
    }
    if (focus && sel !== null) { const st = hex(kindStyle(N[sel].kind).c, 0.75); for (const j of nb[sel]) line(sel, j, st, 1.4 * U); }
    else if (hlOn) for (const h of hl) { const st = hex(kindStyle(N[h].kind).c, 0.5); for (const j of nb[h]) line(h, j, st, 1.1 * U); }
    // 光の粒
    for (let q = sparks.length - 1; q >= 0; q--) {
      const sp = sparks[q]; sp.p += 0.018 * k; if (sp.p >= 1) { sparks.splice(q, 1); continue; }
      const x = PX[sp.a] + (PX[sp.b] - PX[sp.a]) * sp.p, y = PY[sp.a] + (PY[sp.b] - PY[sp.a]) * sp.p, R = 7 * U;
      cx.globalAlpha = 0.95; cx.drawImage(glow[sp.ki], x - R, y - R, R * 2, R * 2);
    }
    cx.globalAlpha = 1;
    // 点
    const labels: Array<{ i: number; x: number; y: number; r: number; dim: boolean; hl: boolean; pri: number }> = [];
    const pulse = Math.sin(now / 320);
    for (let i = 0; i < N.length; i++) {
      const n = N[i], x = PX[i], y = PY[i], col = kindStyle(n.kind).c, isHl = hl.has(i);
      let r = PR[i]; if (isHl) r = Math.max(r * 1.35, 5 * U);
      const dim = !isHl && (focus ? !focus.has(i) : (hlOn && n.heat < 0.25));
      if (n.heat > 0) {
        const h0 = n.heat; n.heat *= Math.pow(0.985, k); if (n.heat < 0.01) n.heat = 0;
        if (h0 > 0.5) { cx.strokeStyle = hex(col, ((h0 - 0.5) * 1.4).toFixed(3)); cx.lineWidth = 2 * U; cx.beginPath(); cx.arc(x, y, r + 26 * U * (1 - h0), 0, 7); cx.stroke(); }
      }
      const R = r * (isHl ? 5.5 : 3.2); if (x < -R || y < -R || x > W + R || y > H + R) continue;
      cx.globalAlpha = dim ? (focus ? 0.12 : 0.28) : (isHl ? 1 : Math.min(1, 0.55 + n.heat * 0.4)); cx.drawImage(glow[n.ki], x - R, y - R, R * 2, R * 2); cx.globalAlpha = 1;
      cx.fillStyle = dim ? (focus ? colDimDot[n.ki] : colMidDot[n.ki]) : (n.hot || isHl ? '#fff' : col); cx.beginPath(); cx.arc(x, y, r, 0, 7); cx.fill();
      if (isHl) { cx.strokeStyle = col; cx.lineWidth = 2 * U; cx.beginPath(); cx.arc(x, y, r + (5 + pulse * 2) * U, 0, 7); cx.stroke(); }
      if (isHl || (focus ? focus.has(i) || i === hover : (n.deg >= 20 || n.heat > 0.25 || i === hover)))
        labels.push({ i, x, y, r: isHl ? r + 6 * U : r, dim, hl: isHl, pri: (i === sel ? 4e6 : 0) + (isHl ? 3e6 : 0) + (i === hover ? 2e6 : 0) + (n.heat > 0.25 ? 1e4 * n.heat : 0) + n.deg });
    }
    // 名前: 大事なものから置き、重なるものは出さない
    labels.sort((a, b) => b.pri - a.pri); const placed: Array<[number, number, number, number]> = [];
    cx.textAlign = 'center'; cx.textBaseline = 'alphabetic'; cx.lineJoin = 'round';
    for (const lb of labels) {
      const n = N[lb.i], strong = lb.i === sel || lb.hl;
      const fs = Math.round((10.5 + Math.min(n.deg, 40) / 10 + (strong ? 4 : 0)) * U), font = `${strong ? 700 : 500} ${fs}px "Hiragino Sans","Yu Gothic UI","Meiryo",system-ui,sans-serif`;
      cx.font = font; const tw = textW(font, n.id); let bl = lb.y - lb.r - 6 * U, lx = lb.x;
      if (strong) { lx = clamp(lx, tw / 2 + 6, W - tw / 2 - 6); if (bl - fs < 2) bl = lb.y + lb.r + fs + 4 * U; }
      const x0 = lx - tw / 2 - 3, x1 = lx + tw / 2 + 3; let y0 = bl - fs, y1 = bl + fs * 0.25;
      if (x1 < 0 || x0 > W || y1 < 0 || y0 > H) continue;
      const hits = () => placed.some((p) => x0 < p[2] && x1 > p[0] && y0 < p[3] && y1 > p[1]);
      let hit = hits();
      if (hit && strong) { bl = lb.y + lb.r + fs + 4 * U; y0 = bl - fs; y1 = bl + fs * 0.25; hit = false; }
      if (hit) continue; placed.push([x0, y0, x1, y1]);
      cx.strokeStyle = lb.dim ? 'rgba(0,0,0,.25)' : 'rgba(0,0,0,.7)'; cx.lineWidth = Math.max(2.5, fs * 0.22); cx.strokeText(n.id, lx, bl);
      cx.fillStyle = lb.dim ? 'rgba(230,238,240,.3)' : (lb.hl ? '#fff' : 'rgba(230,238,240,.92)'); cx.fillText(n.id, lx, bl);
    }
  }
  raf = requestAnimationFrame(draw);

  // ---- 光らせる ----
  function markHot(id: string) { const i = idx.get(id); if (i === undefined) return; const n = N[i]; if (!n.hot) { n.hot = true; hot++; o.onHot(hot); } }
  function ignite(id: string) {
    const i = idx.get(id); if (i === undefined) return; markHot(id);
    if (document.hidden) return;   // 裏にある間は光の粒を溜めない
    const n = N[i]; n.heat = 1;
    nb[i].slice(0, 8).forEach((j, q) => later(() => { if (sparks.length < 300) sparks.push({ a: i, b: j, p: 0, ki: n.ki }); N[j].heat = Math.max(N[j].heat, 0.45); }, q * 90));
  }

  // ---- 札 (選んだ言葉) ----
  function renderPanel() {
    panel.replaceChildren();
    if (sel === null) return;
    const n = N[sel], kd = kindStyle(n.kind), list = nb[sel].slice().sort((a, b) => N[b].deg - N[a].deg), show = list.slice(0, 14);
    const x = document.createElement('button'); x.className = 'gx'; x.type = 'button'; x.setAttribute('aria-label', '閉じる'); x.textContent = '✕'; x.onclick = () => select(null);
    const h2 = document.createElement('h2'); h2.style.color = kd.c; h2.textContent = n.id;
    const k1 = document.createElement('div'); k1.className = 'k'; k1.textContent = `${kd.name} · つながり ${n.deg}`;
    const k2 = document.createElement('div'); k2.className = 'k'; k2.append('左の流れに '); const b = document.createElement('b'); b.textContent = String(o.rowsFor(n.id)); k2.append(b, ' 行');
    const box = document.createElement('div'); box.className = 'nb';
    for (const j of show) { const sp = document.createElement('span'); sp.style.color = kindStyle(N[j].kind).c; sp.textContent = N[j].id; sp.onclick = () => select(N[j].id); box.append(sp); }
    if (list.length > show.length) { const em = document.createElement('em'); em.textContent = `ほか ${list.length - show.length}`; box.append(em); }
    panel.append(x, h2, k1, k2, box);
  }
  function select(id: string | null) {
    const i = id === null ? null : idx.get(id) ?? null;
    sel = i; lastInput = performance.now();
    if (i === null) { panel.classList.remove('on'); selBox = null; panel.replaceChildren(); }
    else { renderPanel(); panel.classList.add('on'); panel.scrollTop = 0; measurePanel(); }
    o.onSelect(i === null ? null : N[i].id);
  }
  const showReset = () => { resetBtn.classList.toggle('on', uz !== 1 || upx !== 0 || upy !== 0); };
  function resetView() { uz = 1; upx = 0; upy = 0; showReset(); }

  // ---- 選ぶ・寄る・ずらす ----
  const at = (e: PointerEvent): [number, number] => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const pick = (mx: number, my: number, reach: number) => { let best: number | null = null, bd = reach; for (let i = 0; i < N.length; i++) { const d = Math.hypot(PX[i] - mx, PY[i] - my) - PR[i]; if (d < bd) { bd = d; best = i; } } return best; };
  const touched = () => { lastInput = performance.now(); };
  const pts = new Map<number, { x: number; y: number; x0: number; y0: number; t: number; moved: boolean }>();
  let pinch: { d: number; uz: number } | null = null, multi = false;
  const pdist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };
  const onDown = (e: PointerEvent) => {
    touched(); if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { cv.setPointerCapture(e.pointerId); } catch { /* 取れなくてもよい */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t: performance.now(), moved: false });
    if (pts.size === 1) multi = false;
    if (pts.size === 2) { multi = true; pinch = { d: pdist(), uz }; }
  };
  const onMove = (e: PointerEvent) => {
    touched(); const p = pts.get(e.pointerId); const U = o.scale();
    if (!p) { if (e.pointerType === 'mouse') { const [mx, my] = at(e); hover = pick(mx, my, 10 * U); cv.style.cursor = hover !== null ? 'pointer' : 'default'; } return; }
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    if (!p.moved && Math.hypot(p.x - p.x0, p.y - p.y0) > (e.pointerType === 'mouse' ? 5 : 10)) p.moved = true;
    if (pts.size === 2 && pinch) { uz = clamp(pinch.uz * pdist() / pinch.d, 0.4, 6); showReset(); }
    else if (pts.size === 1 && p.moved && sel === null) { upx += dx; upy += dy; showReset(); cv.style.cursor = 'grabbing'; }
  };
  const pointerEnd = (e: PointerEvent, cancelled: boolean) => {
    const p = pts.get(e.pointerId); if (!p) return; pts.delete(e.pointerId); if (pts.size < 2) pinch = null; cv.style.cursor = 'default';
    if (cancelled || multi || p.moved || performance.now() - p.t > 700) return;
    const [mx, my] = at(e); const i = pick(mx, my, (e.pointerType === 'mouse' ? 12 : 26) * o.scale());
    if (i === null && sel === null) return;
    select(i === null || i === sel ? null : N[i].id);
  };
  const onUp = (e: PointerEvent) => pointerEnd(e, false);
  const onCancel = (e: PointerEvent) => pointerEnd(e, true);
  const onLeave = (e: PointerEvent) => { if (e.pointerType === 'mouse' && !pts.size) hover = null; };
  const onWheel = (e: WheelEvent) => { touched(); uz = clamp(uz * (e.deltaY < 0 ? 1.1 : 0.9), 0.4, 6); showReset(); e.preventDefault(); };
  const onCtx = (e: Event) => e.preventDefault();
  cv.addEventListener('pointerdown', onDown);
  cv.addEventListener('pointermove', onMove);
  cv.addEventListener('pointerup', onUp);
  cv.addEventListener('pointercancel', onCancel);
  cv.addEventListener('pointerleave', onLeave);
  cv.addEventListener('wheel', onWheel, { passive: false });
  cv.addEventListener('contextmenu', onCtx);
  panel.addEventListener('pointerdown', touched);
  resetBtn.addEventListener('click', resetView);

  return {
    ignite, markHot, select, resetView,
    setRowTerms(ids) { hl = new Set(ids.map((id) => idx.get(id)).filter((i): i is number => i !== undefined)); lastInput = performance.now(); },
    selected: () => (sel === null ? null : N[sel].id),
    refreshPanel() { if (sel !== null) renderPanel(); },
    destroy() {
      dead = true; cancelAnimationFrame(raf);
      for (const t of timers) clearTimeout(t);
      timers.clear();
      ro?.disconnect();
      window.removeEventListener('resize', size);
      document.removeEventListener('visibilitychange', onVis);
      cv.removeEventListener('pointerdown', onDown);
      cv.removeEventListener('pointermove', onMove);
      cv.removeEventListener('pointerup', onUp);
      cv.removeEventListener('pointercancel', onCancel);
      cv.removeEventListener('pointerleave', onLeave);
      cv.removeEventListener('wheel', onWheel);
      cv.removeEventListener('contextmenu', onCtx);
      panel.removeEventListener('pointerdown', touched);
      resetBtn.removeEventListener('click', resetView);
    },
  };
}
