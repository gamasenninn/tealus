/**
 * docs/19 モニター画面 — 画面の決まり (React に依らない部分。テストは __tests__/monitorLogic.test.ts)
 * ★ 見せる範囲は本体 (/api/monitor/*・モニターの socket) が決める (§4)。ここは受け取ったものの並べ方だけ
 */
import type { Message } from '../../types';

/** 流れの行の上限 (§7 出しっぱなしで重くならないこと) */
export const MAX_ROWS = 200;
/** 会話の窓が自動で閉じるまで (§3・§10 の 2: 案 60 秒) */
export const IDLE_CLOSE_MS = 60_000;
/** 会話の窓の前後の件数 (§10 の 1: 案 前 8・後 4) */
export const CONTEXT_BEFORE = 8;
export const CONTEXT_AFTER = 4;

export interface MonitorMessage extends Message {
  room_name?: string | null;
  /** 本体が付けていれば使う (無ければ agent:status で見た AI の口座で決める) */
  sender_is_bot?: boolean;
}

export interface MonitorRoom { id: string; name: string; type?: string }
export interface MonitorTerm { id: string; kind: string; status?: string; aliases?: string[] }
export interface MonitorLink { s: string; t: string }

export type RowKind = 'text' | 'voice' | 'img' | 'ai' | 'cc' | 'task';
export type Filter = 'all' | 'voice' | 'ai' | 'cc' | 'task';

/** 部屋の色 (部屋の ID から決める。同じ部屋はいつも同じ色、§9) */
const ROOM_PALETTE = ['#00B4A0', '#f2b84b', '#7fb7ff', '#5aa9e6', '#ef6461', '#c79bff', '#3ccf8e', '#e08bbd', '#9ad0c2', '#ffb27a', '#8fd16a', '#d6a2e8'];
export function roomColor(roomId: string): string {
  let h = 2166136261;
  for (let i = 0; i < roomId.length; i++) { h ^= roomId.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return ROOM_PALETTE[h % ROOM_PALETTE.length];
}

const CC_AT_LINE_HEAD = /(^|\n)@cc-[\w-]+/;

/** 行の種類の印 (声・写真・班・タスク・AI) */
export function messageKind(m: MonitorMessage, botIds: ReadonlySet<string> = new Set()): RowKind {
  if (m.type === 'voice') return 'voice';
  if (m.type === 'image' || m.type === 'video') return 'img';
  if (m.content && CC_AT_LINE_HEAD.test(m.content)) return 'cc';
  if (m.tags?.some((t) => t.is_todo)) return 'task';
  if (m.sender_is_bot || botIds.has(m.sender_id)) return 'ai';
  return 'text';
}

export function matchesFilter(kind: RowKind, filter: Filter): boolean {
  return filter === 'all' || kind === filter;
}

/** 部屋で絞る (§4.5 カードの詳細から。null なら全部) */
export function matchesRoom(m: MonitorMessage, roomId: string | null): boolean {
  return roomId === null || m.room_id === roomId;
}

/** 声で、文字起こしがまだ済んでいない (済み・失敗でない) */
export function isTranscribing(m: MonitorMessage): boolean {
  if (m.type !== 'voice') return false;
  const st = m.transcription?.status;
  return st !== 'done' && st !== 'error';
}

/** 1 行に出す文 */
export function displayText(m: MonitorMessage): string {
  if (m.type === 'voice') return m.transcription?.formatted_text || m.transcription?.raw_text || m.content || '';
  if (m.content) return m.content;
  if (m.type === 'image') return '[写真]';
  if (m.type === 'video') return '[動画]';
  if (m.type === 'file') return '[ファイル]';
  if (m.type === 'stamp') return m.stamp?.label ? `[スタンプ ${m.stamp.label}]` : '[スタンプ]';
  return '';
}

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface TermMatcher {
  /** 本文に出た言葉の ID (出た順・重複なし) */
  find(text: string): string[];
  /** 切り分け用の正規表現 (言葉と別名と @cc-。無ければ mention だけ) */
  re: RegExp;
  /** 見つけた文字列 → 言葉の ID */
  idOf: Map<string, string>;
}

/** 辞書の言葉と別名を、本文の中からそのまま探す (§3.1)。長い言葉を先に取る */
export function buildTermMatcher(terms: readonly MonitorTerm[]): TermMatcher {
  const idOf = new Map<string, string>();
  for (const t of terms) {
    for (const s of [t.id, ...(t.aliases ?? [])]) {
      // ★ 監査 (6): 1 文字の言葉・別名は当てない (「作業中」「午前中」の「中」でほぼ全部の投稿が光る)
      if (s && [...s].length >= 2 && !idOf.has(s)) idOf.set(s, t.id);
    }
  }
  const words = [...idOf.keys()].sort((a, b) => b.length - a.length).map(reEsc);
  const termRe = words.length ? new RegExp(words.join('|'), 'g') : null;
  const re = new RegExp(`(@cc-[\\w-]+${words.map((w) => `|${w}`).join('')})`, 'g');
  return {
    re,
    idOf,
    find(text: string) {
      if (!termRe || !text) return [];
      const out: string[] = [];
      for (const m of text.matchAll(termRe)) {
        const id = idOf.get(m[0]);
        if (id && !out.includes(id)) out.push(id);
      }
      return out;
    },
  };
}

export type Segment = { kind: 'text'; text: string } | { kind: 'mention'; text: string } | { kind: 'term'; text: string; termId: string };

/** 本文を 言葉・mention・ふつう の切れに分ける (画面で印を付けるため。HTML を組み立てない) */
export function splitByTerms(text: string, matcher: TermMatcher): Segment[] {
  const out: Segment[] = [];
  text.split(matcher.re).forEach((p, k) => {
    if (!p) return;
    if (k % 2 === 0) { out.push({ kind: 'text', text: p }); return; }
    const id = matcher.idOf.get(p);
    if (id) out.push({ kind: 'term', text: p, termId: id });
    else out.push({ kind: 'mention', text: p });
  });
  return out;
}

/** 流れに 1 行足す (新しいものが上)。同じ ID は差し替え。200 で切る */
export function upsertRow(rows: readonly MonitorMessage[], m: MonitorMessage): MonitorMessage[] {
  const i = rows.findIndex((r) => r.id === m.id);
  if (i >= 0) { const next = rows.slice(); next[i] = { ...rows[i], ...m }; return next; }
  const next = [m, ...rows];
  if (next.length > MAX_ROWS) next.length = MAX_ROWS;
  return next;
}

/** 取り直した一覧 (新しい順) と今の行をまとめる (つなぎ直したとき)。ID で重ねない・新しい順・200 で切る */
export function mergeRows(rows: readonly MonitorMessage[], fetched: readonly MonitorMessage[]): MonitorMessage[] {
  const byId = new Map<string, MonitorMessage>();
  for (const r of [...rows, ...fetched]) byId.set(r.id, { ...byId.get(r.id), ...r });
  return [...byId.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)).slice(0, MAX_ROWS);
}

/**
 * ★ 監査 (3)(7): 取り直した一覧 (新しい順・最大 limit 件) と、今見せてよい部屋で、今の行をふるってからまとめる。
 * - 一覧に無い部屋 (外された・「出さない」にした) の行は落とす
 * - 取り直した範囲 (いちばん古い行より新しい。件数が limit より少なければ全部) にあるのに結果に無い行は落とす (切れている間に消された)
 */
export function reconcileRows(rows: readonly MonitorMessage[], fetched: readonly MonitorMessage[], roomIds: ReadonlySet<string>, limit: number): MonitorMessage[] {
  const got = new Set(fetched.map((f) => f.id));
  const oldest = fetched.length >= limit ? fetched.reduce((o, f) => (f.created_at < o ? f.created_at : o), fetched[0].created_at) : null;
  const kept = rows.filter((r) => roomIds.has(r.room_id) && (got.has(r.id) || (oldest !== null && r.created_at < oldest)));
  return mergeRows(kept, fetched.filter((f) => roomIds.has(f.room_id)));
}

export function applyUpdate(rows: MonitorMessage[], id: string, fn: (r: MonitorMessage) => MonitorMessage): MonitorMessage[] {
  const i = rows.findIndex((r) => r.id === id);
  if (i < 0) return rows;
  const next = rows.slice(); next[i] = fn(rows[i]); return next;
}

export function removeRow(rows: MonitorMessage[], id: string): MonitorMessage[] {
  return rows.filter((r) => r.id !== id);
}

const localDay = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** 今日 (手元の日付) の行の数。★ この画面が受け取った分だけ (最大 200)。会社全体の数ではない */
export function countToday(rows: readonly MonitorMessage[], now: Date): number {
  const today = localDay(now);
  return rows.filter((r) => localDay(new Date(r.created_at)) === today).length;
}

export function countRecent(rows: readonly MonitorMessage[], now: Date, ms: number): number {
  const from = now.getTime() - ms;
  return rows.filter((r) => { const t = new Date(r.created_at).getTime(); return t >= from && t <= now.getTime() + 60_000; }).length;
}

export interface IdleTimer { touch(): void; stop(): void; remainingMs(): number }

/** さわらなければ ms で onExpire (会話の窓を閉じる)。touch で数え直し、stop で止める */
export function createIdleTimer(ms: number, onExpire: () => void): IdleTimer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deadline = 0;
  return {
    touch() {
      if (timer) clearTimeout(timer);
      deadline = Date.now() + ms;
      timer = setTimeout(() => { timer = null; deadline = 0; onExpire(); }, ms);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null; deadline = 0;
    },
    remainingMs() { return deadline ? Math.max(0, deadline - Date.now()) : 0; },
  };
}
