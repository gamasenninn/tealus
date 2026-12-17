/**
 * モニター画面の様子のカード (docs/19 §4.4・§6.1 ②、#693、2026-12-17)。GET /api/monitor/summary が 30 秒ごとに呼ぶ。
 *
 * ★ 数は全部「その人のモニターの範囲の部屋で」数える (管理者も)。範囲は db/queries/monitorScope の 1 か所。
 *   会社全体の数を一般の人に出すと、入っていない部屋の動きが透けるため (§4.4)
 * ★ 管理者だけのカード: 見張り・班の便・動いているもの (通話・配達役)。一般の人には鍵ごと返さない (空の値も置かない)
 * ★ しまっておく仕組みは作らない (§6.1。測って遅ければ足す)
 * ★ 今日・今週は日本時間 (Asia/Tokyo) で区切る
 * ★ 監査 (12-17 fable) で直したこと:
 *   - 接続は 1 本だけ借りて順に流す (1 回の呼び出しで束から 6 本借りていた。壁の画面が何枚もあるとチャットの要求が接続待ちで落ちうる)
 *   - 1 つの項が読めなくても全体は返す (その項だけ null・記録に warn)
 *   - 鼓動は本体の口座で読む (鼓動の表の RLS は「自分の行か管理者」なので、一般の人には AI がいつも不明になっていた)。返すのは○×だけ
 *   - 鼓動は決まった送り主のものだけ (見張りの設定の from_user_id と、agent-server は鼓動で覚えたアシスタントの口座)
 */
import type pg from 'pg';
import { pool } from '../db/pool.mts';
import { runAsSystem } from '../db/userContext.mts';
import { monitorRoomIdsSql } from '../db/queries/monitorScope.mts';
import { getLastWatchdogResults, type LastWatchdogResults } from './watchdogRunner.mts';
import { loadWatchdogs } from './watchdogs.mts';
import { knownAssistantSender } from './cc/ccIntake.mts';
import { getState as rtcReachable } from './capabilityWatcher.mts';
import { latestTranscriptionLateral } from './transcriptionLatest.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

/** 鼓動がこれより古ければ止まっているとみなす (鼓動は 1 分ごと) */
export const HEARTBEAT_STALE_MS = 3 * 60_000;

export interface MonitorSummary {
  viewer: 'admin' | 'general';
  /** 動いているもの。core は答えている時点で true。ai は agent-server の鼓動 (無い・読めなければ null) */
  health: { core: true; ai: boolean | null; rtc?: boolean; courier?: boolean | null };
  /** 鼓動が最後に来た時刻 (カードの詳細 §4.5)。時刻だけで中身は返さない。courier は管理者だけ */
  beats: { ai: string | null; courier?: string | null };
  /** null = 読めなかった (画面は「取れません」) */
  posts: {
    today: number;
    last10min: number;
    /** 古い順に 7 日 (最後が今日) */
    week: Array<{ date: string; count: number }>;
    /** 今月の 1 日から今日まで日ごと (日本時間)。カードの詳細の「今月」(§4.5) */
    month: Array<{ date: string; count: number }>;
    /** 範囲の部屋の全部 (今日の投稿の多い順)。カードは上位だけ、詳細で全部を出す (§4.5) */
    rooms_today: Array<{ room_id: string; name: string | null; count: number }> | null;
  } | null;
  /** 今日の声の投稿と、文字起こしの状態 (最新の版で数える)。none = 文字起こしの行が無い声 (足すと today になる) */
  voice: { today: number; done: number; working: number; error: number; none: number } | null;
  tasks: { open: number; due: number } | null;
  watchdogs?: LastWatchdogResults | null;
  courier?: { at: string; pending: number; teams: Array<{ name: string; state: string; pending: number; since: string | null }>; problem?: string } | null;
}

// ── 試験の口 ──
let clock: () => number = () => Date.now();
/** 時刻を止める (今日・今週・直近 10 分の区切りの試験)。null で戻す */
export function _setMonitorClockForTest(fn: (() => number) | null): void { clock = fn ?? (() => Date.now()); }
let sendersOverride: Record<string, string[]> | null = null;
/** 鼓動の送り主を決める (null で設定ファイルから)。空の一覧は「絞らない」 */
export function _setHeartbeatSendersForTest(v: Record<string, string[]> | null): void { sendersOverride = v; }
let failItem: string | null = null;
/** その項を読めなかったことにする (1 つ落ちても全体は返すことの試験) */
export function _failMonitorItemForTest(name: string | null): void { failItem = name; }

const BEAT_NAMES = ['agent-server', 'courier'] as const;

/**
 * 鼓動を信じる送り主。見張りの設定 (watchdogs.json の heartbeat の from_user_id) と、agent-server は鼓動で覚えたアシスタントの口座。
 * ★ どちらも無ければ絞らない (今までどおり、その名前のいちばん新しい鼓動)。docs/19 §6.2
 */
function heartbeatSenders(): Record<string, string[]> {
  if (sendersOverride) return sendersOverride;
  const out: Record<string, string[]> = { 'agent-server': [], courier: [] };
  for (const w of loadWatchdogs().config?.watches ?? []) {
    if (w.kind === 'heartbeat' && w.heartbeat in out) out[w.heartbeat].push(w.from_user_id);
  }
  const assistant = knownAssistantSender();
  if (assistant) out['agent-server'].push(assistant);
  return out;
}

const iso = (d: Date | undefined) => (d ? new Date(d).toISOString() : null);
const fresh = (lastSeen: Date | undefined, now: number) => lastSeen ? now - new Date(lastSeen).getTime() < HEARTBEAT_STALE_MS : null;
const n = (v: string | undefined) => Number(v ?? 0);

/** 日本時間の日付 (YYYY-MM-DD) */
const jstDate = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);

export async function buildMonitorSummary(userId: string, admin: boolean): Promise<MonitorSummary> {
  const now = clock();
  const nowIso = new Date(now).toISOString();
  const scope = monitorRoomIdsSql('$1');
  // $2 = 今の時刻。今日の始まり・7 日前の始まりは日本時間で
  const today = `($2::timestamptz AT TIME ZONE 'Asia/Tokyo')::date`;
  const todayStart = `(${today}::timestamp AT TIME ZONE 'Asia/Tokyo')`;
  // 今週 (7 日) と今月 (1 日から) の早い方から 1 回なめる
  const scanStart = `(LEAST(${today} - 6, ${today} - (extract(day from ${today})::int - 1))::timestamp AT TIME ZONE 'Asia/Tokyo')`;

  /** 1 つの項を読む。読めなければ null (記録に残して先へ進む) */
  const item = async <T,>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      if (failItem === name) throw new Error('試験の失敗');
      return await fn();
    } catch (err) {
      logger.warn(`[monitor] summary の ${name} が読めませんでした (その項だけ空で返します): ${errorText(err)}`);
      return null;
    }
  };

  // ★ 接続は 1 本 (順に流す)。借りられなければ数の項は全部 null
  let client: pg.PoolClient | null = null;
  try { client = await pool.connect(); } catch (err) { logger.warn(`[monitor] summary: 接続を借りられませんでした: ${errorText(err)}`); }
  const q = <R extends pg.QueryResultRow>(sql: string, params: unknown[]) => {
    if (!client) throw new Error('接続なし');
    return client.query<R>(sql, params);
  };

  let posts: MonitorSummary['posts'] = null;
  let voice: MonitorSummary['voice'] = null;
  let tasks: MonitorSummary['tasks'] = null;
  try {
    // 今日・直近 10 分・今週・今月は 1 回なめる
    const days = await item('posts', async () => (await q<{ d: string; count: string; last10: string }>(
      `SELECT to_char((m.created_at AT TIME ZONE 'Asia/Tokyo')::date, 'YYYY-MM-DD') AS d,
              count(*) AS count,
              count(*) FILTER (WHERE m.created_at >= $2::timestamptz - interval '10 minutes' AND m.created_at <= $2::timestamptz) AS last10
         FROM messages m
        WHERE m.room_id IN (${scope}) AND m.is_deleted = false AND m.created_at >= ${scanStart} AND m.created_at <= $2::timestamptz
        GROUP BY 1`,
      [userId, nowIso])).rows);
    if (days) {
      const byDay = new Map(days.map((r) => [r.d, n(r.count)]));
      const week = Array.from({ length: 7 }, (_, i) => { const date = jstDate(now - (6 - i) * 86_400_000); return { date, count: byDay.get(date) ?? 0 }; });
      const dayOfMonth = Number(jstDate(now).slice(8, 10));
      const month = Array.from({ length: dayOfMonth }, (_, i) => { const date = jstDate(now - (dayOfMonth - 1 - i) * 86_400_000); return { date, count: byDay.get(date) ?? 0 }; });
      const rooms = await item('rooms_today', async () => (await q<{ room_id: string; name: string | null; count: string }>(
        `SELECT m.room_id, r.name, count(*) AS count
           FROM messages m JOIN rooms r ON r.id = m.room_id
          WHERE m.room_id IN (${scope}) AND m.is_deleted = false AND m.created_at >= ${todayStart} AND m.created_at <= $2::timestamptz
          GROUP BY m.room_id, r.name
          ORDER BY count(*) DESC, r.name NULLS LAST`,
        [userId, nowIso])).rows);
      posts = {
        today: week[6].count,
        last10min: days.reduce((s, r) => s + n(r.last10), 0),
        week,
        month,
        rooms_today: rooms ? rooms.map((r) => ({ room_id: r.room_id, name: r.name, count: n(r.count) })) : null,
      };
    }
    voice = await item('voice', async () => {
      const r = (await q<{ today: string; done: string; working: string; error: string; none: string }>(
        `SELECT count(*) AS today,
                count(*) FILTER (WHERE vt.status = 'done') AS done,
                count(*) FILTER (WHERE vt.status IN ('pending', 'transcribing', 'formatting')) AS working,
                count(*) FILTER (WHERE vt.status = 'error') AS error,
                count(*) FILTER (WHERE vt.status IS NULL) AS none
           FROM messages m
           ${latestTranscriptionLateral('m', 'status')}
          WHERE m.room_id IN (${scope}) AND m.is_deleted = false AND m.type = 'voice' AND m.created_at >= ${todayStart} AND m.created_at <= $2::timestamptz`,
        [userId, nowIso])).rows[0];
      return { today: n(r?.today), done: n(r?.done), working: n(r?.working), error: n(r?.error), none: n(r?.none) };
    });
    tasks = await item('tasks', async () => {
      const r = (await q<{ open: string; due: string }>(
        `SELECT count(*) FILTER (WHERE status = 'open') AS open,
                count(*) FILTER (WHERE status = 'open' AND due_date IS NOT NULL AND due_date <= ${today}) AS due
           FROM tasks WHERE owner_id = $1`,
        [userId, nowIso])).rows[0];
      return { open: n(r?.open), due: n(r?.due) };
    });
  } finally {
    client?.release();
  }

  // ★ 鼓動は本体の口座で読む (docs/17 §3.4)。返すのは○× (と管理者には班の便の数) だけ
  const senders = heartbeatSenders();
  const beats = await item('heartbeats', () => runAsSystem(async () => (await pool.query<{ name: string; user_id: string; last_seen: Date; info: Record<string, unknown> }>(
    `SELECT name, user_id, last_seen, info FROM heartbeats WHERE name = ANY($1::text[]) ORDER BY last_seen DESC`, [[...BEAT_NAMES]])).rows));
  const allowed = (b: { name: string; user_id: string }) => (senders[b.name]?.length ? senders[b.name].includes(b.user_id) : true);
  const beat = (name: string) => beats?.find((b) => b.name === name && allowed(b));

  const summary: MonitorSummary = {
    viewer: admin ? 'admin' : 'general',
    health: { core: true, ai: fresh(beat('agent-server')?.last_seen, now) },
    beats: { ai: iso(beat('agent-server')?.last_seen) },
    posts,
    voice,
    tasks,
  };
  if (admin) {
    // ★ 12-17 18:12 配達役は 2 台ある (本機とバックアップマシン、班は重ならない)。いちばん新しい 1 行だけ取ると、
    //   届いた順で班が 1 つ (dbbackup) に減ったり戻ったりした → 決まった送り主の鼓動を全部合わせる。
    //   ○× は全部が新しいときだけ○、時刻は古い方 (どれかが止まれば分かるように)
    const cs = (beats ?? []).filter((b) => b.name === 'courier' && allowed(b));
    const oldest = cs.length ? cs.reduce((a, b) => (new Date(a.last_seen) < new Date(b.last_seen) ? a : b)) : undefined;
    summary.health.rtc = rtcReachable();
    summary.health.courier = fresh(oldest?.last_seen, now);
    summary.beats.courier = iso(oldest?.last_seen);
    summary.watchdogs = getLastWatchdogResults();
    summary.courier = oldest ? courierCard(oldest.last_seen, cs.map((c) => c.info)) : null;
  }
  return summary;
}

const sinceOf = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** 配達役の鼓動 → 班ごとの状態と新着の数 (本文は載っていない。docs/12 §7) */
function courierCard(lastSeen: Date, infos: Array<Record<string, unknown>>): NonNullable<MonitorSummary['courier']> {
  const teams = infos.flatMap((info) => {
    const bridges = (info?.bridges && typeof info.bridges === 'object' ? info.bridges : {}) as Record<string, { state?: unknown; pending?: unknown; since?: unknown }>;
    return Object.entries(bridges).map(([name, b]) => ({
      name, state: typeof b?.state === 'string' ? b.state : '?', pending: typeof b?.pending === 'number' ? b.pending : 0,
      since: sinceOf(b?.since),   // ★ 12-17 19:34 今の状態になった時刻 (直近で使われた順に並べる)。読めなければ null
    }));
  }).sort((a, b) => a.name.localeCompare(b.name));
  const problems = infos.map((i) => i?.problem).filter((p): p is string => typeof p === 'string' && p !== '');
  return {
    at: new Date(lastSeen).toISOString(),
    pending: teams.reduce((s, t) => s + t.pending, 0),
    teams,
    ...(problems.length ? { problem: problems.join(' / ') } : {}),
  };
}

// ── 投稿の数の長い範囲 (docs/19 §4.5、小野さん 12-17 19:18) ──
// ★ 30 秒ごとの summary には入れない。詳細でタブを選んだときだけ GET /api/monitor/posts?range= で取る
export const MONITOR_POST_RANGES = { '3m': { unit: 'week', n: 13 }, '6m': { unit: 'week', n: 26 }, '1y': { unit: 'month', n: 12 } } as const;
export type MonitorPostRange = keyof typeof MONITOR_POST_RANGES;
export const isMonitorPostRange = (v: unknown): v is MonitorPostRange => typeof v === 'string' && Object.hasOwn(MONITOR_POST_RANGES, v);

export interface MonitorPosts {
  range: MonitorPostRange;
  unit: 'week' | 'month';
  /** 古い順。start は日本時間の期間の始まり (週は月曜・月は 1 日)。最後の 1 本が今の (途中の) 期間 */
  bars: Array<{ start: string; count: number }>;
}

/** 日本時間で、今を含む期間から数えて n 本の期間の始まり (YYYY-MM-DD、古い順) */
export function monitorPeriodStarts(now: number, unit: 'week' | 'month', n: number): string[] {
  const [y, m, d] = jstDate(now).split('-').map(Number);
  const out: string[] = [];
  if (unit === 'week') {
    const today = Date.UTC(y, m - 1, d);
    const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * 86_400_000;
    for (let i = n - 1; i >= 0; i--) out.push(new Date(monday - i * 7 * 86_400_000).toISOString().slice(0, 10));
  } else {
    for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 10));
  }
  return out;
}

export async function buildMonitorPosts(userId: string, range: MonitorPostRange): Promise<MonitorPosts> {
  const { unit, n: count } = MONITOR_POST_RANGES[range];
  const now = clock();
  const starts = monitorPeriodStarts(now, unit, count);
  // ★ summary の投稿の数と同じ形 (範囲は monitorScope の 1 か所・消した投稿は入れない・今より後は入れない)。runAsSystem は使わない
  const { rows } = await pool.query<{ p: string; count: string }>(
    `SELECT to_char(date_trunc('${unit}', m.created_at AT TIME ZONE 'Asia/Tokyo'), 'YYYY-MM-DD') AS p, count(*) AS count
       FROM messages m
      WHERE m.room_id IN (${monitorRoomIdsSql('$1')}) AND m.is_deleted = false
        AND m.created_at >= ($3::date::timestamp AT TIME ZONE 'Asia/Tokyo') AND m.created_at <= $2::timestamptz
      GROUP BY 1`,
    [userId, new Date(now).toISOString(), starts[0]]);
  const byStart = new Map(rows.map((r) => [r.p, n(r.count)]));
  return { range, unit, bars: starts.map((start) => ({ start, count: byStart.get(start) ?? 0 })) };
}
