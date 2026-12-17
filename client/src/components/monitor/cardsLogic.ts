/**
 * docs/19 §4.4 ② 様子のカード — 描かない部分 (見せ分け・AI が今やっていること)。
 *
 * ★ 管理者だけのカード (見張り・班の便) は、本体が一般の人には鍵ごと返さない。画面は「返ってきたものだけ置く」
 *   (空のカードを置かない。残りのカードが広がる)
 * ★ 数は本体がその人の範囲の部屋で数えたもの (§4.4)。画面で数え直さない
 */

export const SUMMARY_POLL_MS = 30_000;
/** 最後に取れてからこれを超えたら「古い」(本体を不明にし、カードを薄くする。監査 5) */
export const SUMMARY_STALE_MS = 90_000;
/** 見張り・班の便のカードに並べる行の数 (残りは「ほか n 件 (異常 m)」の 1 行) */
export const CARD_ROWS_MAX = 5;
/**
 * AI の表示がこれより古ければ捨てる (idle が届かなかったときに残り続けないように)。
 * ★ 時刻はその部屋の最後の知らせから数える。10 分を超えて途中表示を出し直さない長い仕事 (ディープ) は、動いていても消える (docs/19 §4.4)
 */
export const AGENT_RUN_STALE_MS = 10 * 60_000;

export interface MonitorSummary {
  viewer: 'admin' | 'general';
  health: { core: true; ai: boolean | null; rtc?: boolean; courier?: boolean | null };
  /** null = 本体が読めなかった (カードに「取れません」) */
  posts: {
    today: number;
    last10min: number;
    week: Array<{ date: string; count: number }>;
    rooms_today: Array<{ room_id: string; name: string | null; count: number }> | null;
  } | null;
  /** none = 文字起こしの行が無い声 (足すと today) */
  voice: { today: number; done: number; working: number; error: number; none?: number } | null;
  tasks: { open: number; due: number } | null;
  watchdogs?: { at: string; items: WatchItem[] } | null;
  courier?: { at: string; pending: number; teams: TeamItem[]; problem?: string } | null;
}
export interface WatchItem { id: string; state: string }
export interface TeamItem { name: string; state: string; pending: number }

/** 見張りの異常: ok と skip (稼働時間の外) 以外 */
export const isWatchAbnormal = (w: WatchItem) => w.state !== 'ok' && w.state !== 'skip';
/** 班の便の異常: ok でない・新着がある */
export const isTeamAbnormal = (t: TeamItem) => t.state !== 'ok' || t.pending > 0;

/**
 * ★ 監査 2: 異常を先に並べ (元の順は保つ)、max を超えた分は数だけ返す。カードの下で切れて異常が見えなくならないように
 */
export function abnormalFirst<T>(items: readonly T[], bad: (x: T) => boolean, max: number): { shown: T[]; rest: number; restAbnormal: number; abnormal: number } {
  const sorted = [...items.filter(bad), ...items.filter((x) => !bad(x))];
  const shown = sorted.slice(0, max);
  const hidden = sorted.slice(max);
  return { shown, rest: hidden.length, restAbnormal: hidden.filter(bad).length, abnormal: items.filter(bad).length };
}

export type CardKey = 'health' | 'watch' | 'ai' | 'rooms' | 'voice' | 'courier' | 'tasks' | 'week';

/** 置くカード (順は v3 の案のまま)。管理者だけのものは本体が返したときだけ */
export function visibleCards(s: MonitorSummary | null): CardKey[] {
  if (!s) return [];
  const keys: CardKey[] = ['health'];
  if (s.watchdogs !== undefined) keys.push('watch');
  keys.push('ai', 'rooms', 'voice');
  if (s.courier !== undefined) keys.push('courier');
  keys.push('tasks', 'week');
  return keys;
}

export type Health = 'ok' | 'bad' | 'unknown';
const h = (v: boolean | null | undefined): Health => (v === true ? 'ok' : v === false ? 'bad' : 'unknown');

/** 動いているもの。一般の人は本体と AI だけ (本体が返す項目で決まる) */
export function healthItems(s: MonitorSummary, stale = false): Array<{ label: string; state: Health }> {
  const items: Array<{ label: string; state: Health }> = [
    { label: '本体', state: stale ? 'unknown' : 'ok' },   // ★ 監査 5: 取れなくなって久しければ「答えている」とは言えない
    { label: 'AI', state: h(s.health.ai) },
  ];
  if ('rtc' in s.health) items.push({ label: '通話', state: h(s.health.rtc) });
  if ('courier' in s.health) items.push({ label: '配達役', state: h(s.health.courier) });
  return items;
}

export interface AgentRun { room_id: string; who: string; message: string; at: number }
export interface AgentStatusEvent { room_id?: string; status?: string; message?: string; display_name?: string }

/**
 * socket の agent:status から「AI が今やっていること」を部屋ごとに 1 つ覚える。
 * ★ モニターの範囲の部屋だけ (socket も範囲の部屋にしか入っていないが、二重に見る)。idle・空で消す
 */
export function applyAgentStatus(runs: ReadonlyMap<string, AgentRun>, d: AgentStatusEvent, roomIds: ReadonlySet<string>, now: number): ReadonlyMap<string, AgentRun> {
  // ★ 変わらないときは同じものを返す (agent:status のたびに画面全体を描き直さない)
  if (!d?.room_id || !roomIds.has(d.room_id)) return runs;
  if (!d.status || d.status === 'idle' || !d.message) {
    if (!runs.has(d.room_id)) return runs;
    const next = new Map(runs); next.delete(d.room_id); return next;
  }
  const next = new Map(runs);
  next.set(d.room_id, { room_id: d.room_id, who: d.display_name || 'AI', message: d.message, at: now });
  return next;
}

export function pruneAgentRuns(runs: ReadonlyMap<string, AgentRun>, now: number): ReadonlyMap<string, AgentRun> {
  const next = new Map<string, AgentRun>();
  for (const [k, v] of runs) if (now - v.at <= AGENT_RUN_STALE_MS) next.set(k, v);
  return next.size === runs.size ? runs : next;
}
