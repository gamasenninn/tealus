/**
 * docs/19 §4.4 ② 様子のカード — 描かない部分 (見せ分け・AI が今やっていること)。
 *
 * ★ 管理者だけのカード (見張り・班の便) は、本体が一般の人には鍵ごと返さない。画面は「返ってきたものだけ置く」
 *   (空のカードを置かない。残りのカードが広がる)
 * ★ 数は本体がその人の範囲の部屋で数えたもの (§4.4)。画面で数え直さない
 */
import type { MonitorMessage } from './monitorLogic';
import type { Task } from '../../types';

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
  /** 鼓動が最後に来た時刻 (§4.5 の詳細)。courier は管理者だけ。古い本体は返さない */
  beats?: { ai: string | null; courier?: string | null };
  /** null = 本体が読めなかった (カードに「取れません」) */
  posts: {
    today: number;
    last10min: number;
    week: Array<{ date: string; count: number }>;
    /** 今月の 1 日から今日まで (12-17 19:05)。古い本体は返さない */
    month?: Array<{ date: string; count: number }>;
    rooms_today: Array<{ room_id: string; name: string | null; count: number }> | null;
  } | null;
  /** none = 文字起こしの行が無い声 (足すと today) */
  voice: { today: number; done: number; working: number; error: number; none?: number } | null;
  tasks: { open: number; due: number } | null;
  watchdogs?: { at: string; items: WatchItem[] } | null;
  courier?: { at: string; pending: number; teams: TeamItem[]; problem?: string } | null;
}
export interface WatchItem { id: string; state: string }
/** since = 今の状態になった時刻 (12-17 19:34 から。古い本体は返さない) */
export interface TeamItem { name: string; state: string; pending: number; since?: string | null }

/** 見張りの異常: ok と skip (稼働時間の外) 以外 */
export const isWatchAbnormal = (w: WatchItem) => w.state !== 'ok' && w.state !== 'skip';
/** 班の便の異常: ok でない・新着がある */
/**
 * 班の便の状態 (配達役 courier/src/tick.mts の BridgeState) → 色の印と言葉 (12-17 小野さん「色の印もあったほうがよい」)。
 * ★ 配達役は ok を送らない (idle・busy・delivered がふつう)。前は ok 以外を異常にしていたので、全部の班が異常に見えていた
 */
const TEAM_STATE: Record<string, { dot: 'ok' | 'busy' | 'warn' | 'bad' | 'off'; label: string }> = {
  ok: { dot: 'ok', label: '○' },
  idle: { dot: 'ok', label: '待機' },
  delivered: { dot: 'ok', label: '届けた' },
  busy: { dot: 'busy', label: '作業中' },
  held: { dot: 'warn', label: '保留' },
  missing: { dot: 'warn', label: '見当たらない' },
  unknown: { dot: 'warn', label: '不明' },
  blocked: { dot: 'bad', label: '止まっている' },
  unreadable: { dot: 'bad', label: '読めない' },
  failed: { dot: 'bad', label: '失敗' },
};
const TEAM_NORMAL = new Set(['ok', 'idle', 'delivered', 'busy']);
export const teamState = (state: string) => (Object.hasOwn(TEAM_STATE, state) ? TEAM_STATE[state] : { dot: 'off' as const, label: state });   // ★ 見直し: constructor などで関数を返さない
/** ★ 見直し 5: 作業中に次の便が来ている (busy + 新着) はふつうの順番待ち。異常は「ふつうでない状態」か「手が空いているのに新着が残っている」 */
export const isTeamAbnormal = (t: TeamItem) => !TEAM_NORMAL.has(t.state) || (t.pending > 0 && t.state !== 'busy');

/**
 * 班の便の札の並び (12-17 19:34 小野さん OK、docs/19 §4.5): 稼働中 → 困っているもの → 待機。段の中は直近で使われた順。
 * ★ 困っているものは普段 0 件。出たときに待機の下に埋もれると気づけないので、待機より上
 */
export type TeamGroup = 'active' | 'problem' | 'idle';
const TEAM_ACTIVE = new Set(['delivered', 'busy', 'held']);
export function teamGroup(t: TeamItem): TeamGroup {
  if (TEAM_ACTIVE.has(t.state)) return 'active';
  return isTeamAbnormal(t) ? 'problem' : 'idle';   // ★ 待機でも新着が残っていれば困っているもの (今の「異常」と同じ判断)
}
const GROUP_ORDER: Record<TeamGroup, number> = { active: 0, problem: 1, idle: 2 };
const sinceMs = (t: TeamItem) => { const v = t.since ? Date.parse(t.since) : NaN; return Number.isFinite(v) ? v : -Infinity; };   // 時刻の無いものは段の最後
export function sortTeams(teams: readonly TeamItem[]): TeamItem[] {
  return [...teams].sort((a, b) => GROUP_ORDER[teamGroup(a)] - GROUP_ORDER[teamGroup(b)] || sinceMs(b) - sinceMs(a) || a.name.localeCompare(b.name));
}

/** どれだけ前か (札の隅)。読めない・無いなら空。先の時刻 (時計のずれ) は「今」 */
export function relTime(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const min = Math.floor((now - t) / 60_000);
  if (min < 1) return '今';
  if (min < 60) return `${min} 分前`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} 時間前`;
  return `${Math.floor(min / (24 * 60))} 日前`;
}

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

// ── §4.5 カードの詳細 ──

/** 今日の部屋のカードに出す数 (本体は範囲の部屋を全部返し、詳細で全部を出す) */
export const ROOMS_CARD_MAX = 6;
export interface RoomToday { room_id: string; name: string | null; count: number }

/** カードの上位と、入りきらない部屋の数・その投稿の数 */
export function topRooms(rooms: readonly RoomToday[], max = ROOMS_CARD_MAX): { shown: RoomToday[]; rest: number; restCount: number } {
  const hidden = rooms.slice(max);
  return { shown: rooms.slice(0, max), rest: hidden.length, restCount: hidden.reduce((s, r) => s + r.count, 0) };
}

/** 日本時間の日付 (YYYY-MM-DD) */
const jstDay = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);

/** 流れに読み込んである今日 (日本時間) の声の行を、文字起こしの状態ごとに */
export function voiceRowsByState(rows: readonly MonitorMessage[], now: Date): Record<'done' | 'working' | 'error' | 'none', MonitorMessage[]> {
  const today = jstDay(now.getTime());
  const out = { done: [] as MonitorMessage[], working: [] as MonitorMessage[], error: [] as MonitorMessage[], none: [] as MonitorMessage[] };
  for (const r of rows) {
    if (r.type !== 'voice' || jstDay(new Date(r.created_at).getTime()) !== today) continue;
    const st = r.transcription?.status;
    if (!st) out.none.push(r);
    else if (st === 'done') out.done.push(r);
    else if (st === 'error') out.error.push(r);
    else out.working.push(r);
  }
  return out;
}

/** 自分の残りのタスクを期限の近い順に (期限なしは後ろ・済みは出さない) */
export function tasksByDue<T extends Pick<Task, 'status' | 'due_date'>>(tasks: readonly T[]): T[] {
  return tasks.filter((t) => t.status === 'open')
    .sort((a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999'));
}

/**
 * 自分のタスクを部屋ごとに (12-17 小野さん)。部屋の名前は /api/tasks が返す room_name だけを使う (ほかの部屋を読みに行かない)。
 * 部屋が無い・名前が見えない (入っていない部屋) ものは「部屋なし」で最後。中は期限の近い順
 */
export function tasksByRoom<T extends Pick<Task, 'status' | 'due_date' | 'room_name'> & { room_id?: string | null }>(tasks: readonly T[]): Array<{ key: string; room: string; tasks: T[] }> {
  const NONE = '部屋なし';
  // ★ 見直し: 鍵は部屋の ID (同じ名前の別の部屋・「部屋なし」という名前の部屋を混ぜない)。名前が見えない部屋は「部屋なし」へ
  const groups = new Map<string, { room: string; tasks: T[] }>();
  for (const t of tasksByDue(tasks)) {
    const key = t.room_name ? (t.room_id || `name:${t.room_name}`) : '';   // ID が無い古い形は名前で
    const g = groups.get(key) ?? groups.set(key, { room: key ? t.room_name! : NONE, tasks: [] }).get(key)!;
    g.tasks.push(t);
  }
  return [...groups.entries()]
    .sort(([ka, a], [kb, b]) => (ka === '' ? 1 : kb === '' ? -1 : a.room.localeCompare(b.room, 'ja')))
    .map(([key, g]) => ({ key, room: g.room, tasks: g.tasks }));
}

export interface PostsBar { date: string; count: number; pct: number; md: string; dow: string; weekend: boolean; today: boolean; label: boolean }
const DOW = ['日', '月', '火', '水', '木', '金', '土'];

/**
 * 今週の投稿の詳細のグラフ (12-17 19:05 小野さん「今週と今月・横幅をグラフに」)。
 * 古い順の日ごとの数 (最後が今日) から、棒の高さ (最大を 100)・日付の札・合計を作る。
 * 日付の札は 7 日までは全部、それより長ければ 1 日・5 日おき・今日だけ (今日の隣の印は外す)
 */
export function postsChart(days: ReadonlyArray<{ date: string; count: number }>): { bars: PostsBar[]; total: number; avg: number; max: number } {
  const max = days.reduce((m, d) => Math.max(m, d.count), 0);
  const total = days.reduce((s, d) => s + d.count, 0);
  const last = days.length - 1;
  const bars = days.map((d, i) => {
    const [y, mo, da] = d.date.split('-').map(Number);
    const w = new Date(Date.UTC(y, mo - 1, da)).getUTCDay();
    const marked = da === 1 || da % 5 === 0;
    const label = days.length <= 7 || i === last || (marked && last - i > 1);
    return { date: d.date, count: d.count, pct: max ? Math.round((d.count / max) * 100) : 0, md: `${mo}/${da}`, dow: DOW[w], weekend: w === 0 || w === 6, today: i === last, label };
  });
  return { bars, total, avg: days.length ? Math.round((total / days.length) * 10) / 10 : 0, max };
}

// ── 長い範囲 (12-17 19:18 小野さん「3 か月・6 か月・1 年も」) ──
export type LongRange = '3m' | '6m' | '1y';
export interface MonitorPosts { range: LongRange; unit: 'week' | 'month'; bars: Array<{ start: string; count: number }> }
export interface PeriodBar { start: string; count: number; pct: number; text: string; short: string; current: boolean; label: boolean }

/**
 * 週ごと・月ごとの棒 (古い順・最後が今の途中の期間)。本体の GET /api/monitor/posts の答えから作る。
 * 札 (乗せたとき) は週「9/21〜9/27」・月「2026年1月」。目盛りは週なら月の最初の週と今の週、月なら全部
 */
export function periodChart(periods: ReadonlyArray<{ start: string; count: number }>, unit: 'week' | 'month'): { bars: PeriodBar[]; total: number; avg: number; max: number; per: string } {
  const max = periods.reduce((m, d) => Math.max(m, d.count), 0);
  const total = periods.reduce((s, d) => s + d.count, 0);
  const last = periods.length - 1;
  const bars = periods.map((d, i) => {
    const [y, mo, da] = d.start.split('-').map(Number);
    let text: string, short: string, label: boolean;
    if (unit === 'week') {
      const end = new Date(Date.UTC(y, mo - 1, da + 6));
      text = `${mo}/${da}〜${end.getUTCMonth() + 1}/${end.getUTCDate()}`;
      short = `${mo}/${da}`;
      label = i === last || da <= 7;
    } else {
      text = `${y}年${mo}月`;
      short = `${mo}月`;
      label = true;
    }
    return { start: d.start, count: d.count, pct: max ? Math.round((d.count / max) * 100) : 0, text, short, current: i === last, label };
  });
  return { bars, total, avg: periods.length ? Math.round((total / periods.length) * 10) / 10 : 0, max, per: unit === 'week' ? '1 週平均' : '1 か月平均' };
}
