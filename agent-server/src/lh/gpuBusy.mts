/**
 * ★ 12-23 GPU を Whisper と分け合う札 (docs/18 §6.12、小野さん「A でいこう」)
 *
 * GPU を使う仕事 (v2m班の議事録・portal班の YouTube の取り込み) は、始める前に
 * ~/.tealus/gpu-busy/<名前>.json を置き (scripts/gpu-busy.mjs on <名前>)、終わったら外す。
 * 札がある間、本番の /lh は断り (assertGpuFree)、lh eval は次の問いの前で待つ (waitGpuFree)。
 * 3 時間を越えた札は外し忘れとみて無視する (落ちた仕事の札で LH がずっと止まらないように)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GPU_BUSY_STALE_MS = 3 * 3600_000;

export interface BusyMark { name: string; since: Date; /** 部屋に見せる名前 (札を置いた側が付ける。無ければ name) */ label?: string }

export function gpuBusyDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.LH_GPU_BUSY_DIR?.trim() || path.join(os.homedir(), '.tealus', 'gpu-busy');
}

/** 効いている札 (古い順)。古すぎる札は warn に一言残して数えない。読めない札は数えない */
export function readGpuBusy(dir: string, now: Date, warn?: (line: string) => void): BusyMark[] {
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const marks: BusyMark[] = [];
  for (const file of names) {
    let j: { name?: unknown; since?: unknown; label?: unknown };
    try { j = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as typeof j; } catch { continue; }
    const since = typeof j.since === 'string' ? new Date(j.since) : null;
    if (!since || Number.isNaN(since.getTime())) continue;
    const name = file.replace(/\.json$/, '');
    if (now.getTime() - since.getTime() > GPU_BUSY_STALE_MS) { warn?.(`[LH] GPU の札 ${name} は 3 時間を越えているので無視します (外し忘れ?): ${path.join(dir, file)}`); continue; }
    const label = typeof j.label === 'string' && j.label.trim() ? j.label.trim().slice(0, 40) : undefined;
    marks.push({ name, since, ...(label ? { label } : {}) });
  }
  return marks.sort((a, b) => a.since.getTime() - b.since.getTime());
}

function jstHM(d: Date): string {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(11, 16);
}

export function busyMessage(marks: BusyMark[]): string {
  const who = marks.map((m) => `${m.label ?? m.name} (${jstHM(m.since)} から)`).join('・');
  return `今はこの PC で ${who} が動いているので、手元の AI は答えられません (中身は外の AI には渡していません)。終わってから頼み直してください`;
}

export class GpuBusyError extends Error {
  constructor(message: string) { super(message); this.name = 'GpuBusyError'; }
}

/** 札があれば GpuBusyError を投げる (本番の /lh・対話の CLI。待たせない) */
export function assertGpuFree(dir: string, now: Date, warn?: (line: string) => void): void {
  const marks = readGpuBusy(dir, now, warn);
  if (marks.length) throw new GpuBusyError(busyMessage(marks));
}

/**
 * ★ 監査 44 周目の直すべき 1: 走っている便も、モデルを呼ぶ直前ごとに札を見る (router は頼まれると載せ直すので、
 * 札の後に呼ぶと Whisper が動いている最中に GPU へ戻ってしまう)。札があれば呼ばずに GpuBusyError
 */
export function guardPort<P extends { readonly model: string; chat: (...a: never[]) => Promise<unknown> }>(port: P, check: () => void): P {
  return { ...port, model: port.model, chat: (async (...a: never[]) => { check(); return port.chat(...a); }) as P['chat'] };   // ★ 投げると便のループは「落ちた」で終わる (載せ直さない)
}

/** 札が外れるまで待つ (lh eval の次の問いの前)。待った秒数を返す */
export async function waitGpuFree(dir: string, o: { now: () => Date; sleep: (ms: number) => Promise<void>; log: (line: string) => void; pollMs?: number }): Promise<number> {
  const poll = o.pollMs ?? 30_000;
  const start = o.now().getTime();
  let marks = readGpuBusy(dir, o.now(), o.log);
  if (!marks.length) return 0;
  o.log(`GPU の札があるので待ちます: ${marks.map((m) => m.name).join('・')}`);
  while (marks.length) {
    await o.sleep(poll);
    marks = readGpuBusy(dir, o.now());
  }
  const waited = Math.round((o.now().getTime() - start) / 1000);
  o.log(`GPU の札が外れました (${waited} 秒待った)`);
  return waited;
}
