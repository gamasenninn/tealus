/**
 * 見張り: ポーリングして、変わったときだけ業務メモに知らせる (#595)
 *
 * 設計は docs/09。**足したくなったら先に §6「作らないもの」を読むこと。**
 *
 * ★ 構造はルームトリガー (roomTriggerRunner.mts) と同じ: 判定は watchdogDecide (純関数)、
 *   投稿は postAsUser。ここは**繋ぐだけ**。
 * ★★ 状態は持たない。「前回は ⚠ を出したか」は業務メモの自分の投稿 (印つき) から引く (§3.3)。
 *   本体を再起動しても、止まったままなら 2 度は鳴らない。
 * ★★ 見張りが見張られる側と一緒に死なないよう、本体に置く (§4)。
 */
import { skipWhileRunning, skipNotice } from '../utils/skipWhileRunning.mts';
import fs from 'node:fs';
import { pool } from '../db/pool.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';
import { assessBackup, readLatestBackupLog, type BackupRead } from './backupLog.mts';
import { postAsUser, type PostAsUserResult, type SenderContext } from './postAsUser.mts';
import {
  DEGRADED_PHRASE, decideNotice, judgeBackupLog, judgeDiskFree, judgeHeartbeat, judgePushReach, judgeReplication, judgeRoomQuiet,
  type DiskRead, type ReplicationRead, type LastNotice, type Observation, type PushTarget,
} from './watchdogDecide.mts';
import { getHeartbeat, type Heartbeat } from './heartbeats.mts';
import {
  CONFIG_PATH, loadWatchdogs, markFor,
  type HeartbeatWatch, type Notify, type PushReachWatch, type RoomQuietWatch, type Watch, type WatchdogConfig,
} from './watchdogs.mts';
import { lastPostWithMark, resolveActiveSender } from './autoPostLookup.mts';

/** 判定の間隔。止まったものに気づくのが最大これだけ遅れる。閾値 (150 分・26 時間) に比べて十分短い */
const POLL_MS = 5 * 60_000;
/**
 * 起動の直後は最初の判定を少し待つ。★ 本体が止まっている間は部品が鼓動を送れないので、
 * 長く止まっていた直後に判定すると「鼓動が来ない」と誤って鳴る (docs/09 §7)。
 * 部品の鼓動は 1 分ごとなので、2 分待てば 1 回は届いている。
 */
const FIRST_RUN_MS = 2 * 60_000;

export interface RunDeps {
  now: Date;
  /** ★ id で印を引く。push_reach は人ごとの id (`<行の id>:<user_id>`) */
  lastNotice: (w: Pick<Watch, 'id'>, notify: Notify) => Promise<LastNotice | null>;
  lastPostAt: (w: RoomQuietWatch) => Promise<Date | null>;
  heartbeatOf: (w: HeartbeatWatch) => Promise<Heartbeat | null>;
  readBackup: (dir: string) => Promise<BackupRead>;
  pushTargets: (w: PushReachWatch) => Promise<PushTarget[]>;
  diskFree: (path: string) => Promise<DiskRead>;
  /** 主系の DB に、つながっている待機の数を聞く (docs/09 §3.8) */
  replication: () => Promise<ReplicationRead>;
  resolveSender: (userId: string) => Promise<SenderContext | null>;
  post: (input: { roomId: string; sender: SenderContext; content: string }) => Promise<PostAsUserResult>;
  /** 続けて異常だった回数 (単位の id ごと、alert_after のため)。★ 本体の中だけで持つ (docs/09 §3.3 の例外) */
  streaks?: Map<string, number>;
}

/** 本番の 1 本 (再起動で数え直す) */
const STREAKS = new Map<string, number>();

export interface RunResult {
  id: string;
  state: Observation['state'] | 'error';
  detail: string;
  posted: 'alert' | 'recover' | null;
  /** 判定や投稿に失敗したときの理由 (= 見張り自身の不具合。業務メモには出さない、§3.4) */
  error?: string;
}

/** 知らせの単位。ふつうは設定の 1 行、push_reach は 1 人 (id は `<行の id>:<user_id>`) */
interface Unit { id: string; name: string; kind?: Watch['kind']; alertAfter?: number; observe: () => Promise<Observation> }

async function unitsOf(w: Watch, deps: RunDeps): Promise<Unit[]> {
  switch (w.kind) {
    case 'backup_log': return [{ id: w.id, name: w.name, alertAfter: w.alert_after, observe: async () => judgeBackupLog(assessBackup(await deps.readBackup(w.dir), deps.now)) }];
    case 'room_quiet': return [{ id: w.id, name: w.name, alertAfter: w.alert_after, observe: async () => judgeRoomQuiet(w, await deps.lastPostAt(w), deps.now) }];
    case 'heartbeat': return [{ id: w.id, name: w.name, alertAfter: w.alert_after, observe: async () => judgeHeartbeat(w, await deps.heartbeatOf(w), deps.now) }];
    case 'disk_free': return [{ id: w.id, name: w.name, alertAfter: w.alert_after, kind: w.kind, observe: async () => judgeDiskFree(w, await deps.diskFree(w.path)) }];
    case 'replication': return [{ id: w.id, name: w.name, alertAfter: w.alert_after, observe: async () => judgeReplication(w, await deps.replication()) }];
    case 'push_reach': {
      // ★ 人ごとに開く。状態も人ごとの印から引くので、A が ⚠ のままでも B の ⚠ は出る (docs/09 §3.6)
      const exclude = new Set(w.exclude_user_ids);
      return (await deps.pushTargets(w))
        .filter((t) => !exclude.has(t.user_id))
        .map((t) => ({
          id: `${w.id}:${t.user_id}`,
          name: `${t.display_name} さんへの${w.name}`,
          alertAfter: w.alert_after,
          observe: async () => judgePushReach(t, w.active_within_days, deps.now),
        }));
    }
  }
}

/** 1 周ぶん。★ 1 行の失敗が他を止めないよう、行ごとに (push_reach は人ごとにも) 囲う */
export async function runOnce(config: WatchdogConfig, deps: RunDeps): Promise<RunResult[]> {
  const results: RunResult[] = [];
  let sender: SenderContext | null | undefined;
  for (const w of config.watches) {
    if (!w.enabled) continue;
    let units: Unit[];
    try {
      units = await unitsOf(w, deps);
    } catch (err) {
      results.push({ id: w.id, state: 'error', detail: '対象の取得に失敗', posted: null,
        error: errorText(err) });
      continue;
    }
    for (const u of units) {
      try {
        const obs = await u.observe();
        // ★ 稼働時間の外 (使っていない人) は前回の知らせも引かない (DB を無駄に叩かない)
        if (obs.state === 'skip') { results.push({ id: u.id, state: 'skip', detail: obs.detail, posted: null }); continue; }
        const d = decideNotice(u, obs, await deps.lastNotice(u, config.notify), deps.now);
        // ★ alert_after: 続けて異常だった回数が足りなければ ⚠ を待つ。正常に戻れば数え直す。✅ は待たない (docs/09 §3.3)
        const streaks = deps.streaks ?? STREAKS;
        const streak = obs.state === 'down' ? (streaks.get(u.id) ?? 0) + 1 : 0;
        streaks.set(u.id, streak);
        const need = u.alertAfter ?? 1;
        if (d.kind === 'alert' && streak < need) {
          results.push({ id: u.id, state: obs.state, detail: `${obs.detail} (異常 ${streak}/${need} 回目、続いたら知らせる)`, posted: null });
          continue;
        }
        if (!d.kind || !d.body) { results.push({ id: u.id, state: obs.state, detail: obs.detail, posted: null }); continue; }

        if (sender === undefined) sender = await deps.resolveSender(config.notify.as_user_id);
        if (!sender) {
          results.push({ id: u.id, state: obs.state, detail: obs.detail, posted: null,
            error: `投稿する人 (as_user_id ${config.notify.as_user_id}) が見つからないか、無効です` });
          continue;
        }
        const posted = await deps.post({ roomId: config.notify.room_id, sender, content: d.body });
        results.push(posted.ok
          ? { id: u.id, state: obs.state, detail: obs.detail, posted: d.kind }
          : { id: u.id, state: obs.state, detail: obs.detail, posted: null, error: posted.reason });
      } catch (err) {
        results.push({ id: u.id, state: 'error', detail: '判定中に例外', posted: null,
          error: errorText(err) });
      }
    }
  }
  return results;
}

// --- 本番の配線 ------------------------------------------------------------

/** ★ 業務メモの自分の投稿 (印つき) のうち最新。1 行目が ⚠ なら「止まっていると知らせ済み」 */
async function lastNoticeFromRoom(w: Pick<Watch, 'id'>, notify: Notify): Promise<LastNotice | null> {
  // 引き方はトリガーと共通 (services/autoPostLookup。印の中の _ % を文字として扱う)
  const row = await lastPostWithMark(notify.room_id, notify.as_user_id, markFor(w.id));
  if (!row) return null;
  const alert = row.content.startsWith('⚠');
  return { kind: alert ? 'alert' : 'recover', at: row.created_at, degraded: alert && row.content.split('\n')[0].endsWith(DEGRADED_PHRASE) };
}

export async function lastPostAtFromRoom(w: RoomQuietWatch): Promise<Date | null> {   // export はテスト用 (integration/watchdogRoomQuiet)
  // ★ content_contains は position で見る (LIKE の % _ を逃がさなくてよい)
  const { rows } = await pool.query<{ at: Date | null }>(
    `SELECT MAX(created_at) AS at FROM messages
      WHERE room_id = $1 AND sender_id = ANY($2::uuid[]) AND is_deleted = false
        AND ($3::text IS NULL OR position($3::text in COALESCE(content, '')) > 0)`,
    [w.room_id, w.from_user_ids, w.content_contains ?? null],
  );
  return rows[0]?.at ?? null;
}

/** ★ 名前だけでなく送り手でも絞る (別の人が同じ名前で送った鼓動を拾わない) */
function heartbeatOfWatch(w: HeartbeatWatch): Promise<Heartbeat | null> {
  return getHeartbeat(w.from_user_id, w.heartbeat);
}

/**
 * push_reach の対象 (docs/09 §3.6): 有効で機械でない利用者のうち、部屋に 1 つ以上入っている人。
 * ★ 「最近使っている」は既読の記録で見る (users.last_seen_at はどこからも更新されていない)
 */
async function pushTargetsFromDb(): Promise<PushTarget[]> {
  const { rows } = await pool.query<PushTarget>(
    `SELECT u.id AS user_id, u.display_name,
            (SELECT COUNT(*)::int FROM push_subscriptions p WHERE p.user_id = u.id AND p.is_active) AS active_subs,
            (SELECT COUNT(*)::int FROM push_subscriptions p WHERE p.user_id = u.id) AS total_subs,
            (SELECT MAX(p.updated_at) FROM push_subscriptions p
              WHERE p.user_id = u.id AND NOT p.is_active
                -- ★ 無効にした時刻は 10-16 から updated_at に残す (push.mts)。それ以前の行の updated_at は
                --   登録 (登録し直し) の時刻で、無効になった時刻ではない (本番の実例: 10-13 に無効 → 10-05 と出た)。
                --   ★ 時刻が分からない行は数えない = 本文に時刻を書かない
                AND p.updated_at >= TIMESTAMPTZ '2026-10-16 05:00:00+00') AS last_lost_at,
            (SELECT MAX(c.last_read_at) FROM room_read_cursors c WHERE c.user_id = u.id) AS last_read_at
       FROM users u
      WHERE u.is_active AND NOT u.is_bot
        AND EXISTS (SELECT 1 FROM room_members m WHERE m.user_id = u.id)
      ORDER BY u.created_at`,
  );
  return rows;
}

async function diskFreeOf(p: string): Promise<DiskRead> {
  try {
    const st = await fs.promises.statfs(p);
    return { freeBytes: st.bavail * st.bsize };
  } catch (err) {
    return { error: errorText(err) };
  }
}

/**
 * つながっている待機の数 (docs/09 §3.8)。★ pg_read_all_stats の無い口座にも行は見え、中身 (状態・遅れ) だけが空になる。
 *   行を数えるだけなので、本体の口座のままで読める (待機が戻ったら本番で確かめる、#685)
 */
async function replicationOf(): Promise<ReplicationRead> {
  try {
    const { rows } = await pool.query<{ in_recovery: boolean; standbys: number }>(
      'SELECT pg_is_in_recovery() AS in_recovery, (SELECT count(*) FROM pg_stat_replication)::int AS standbys',
    );
    return { standbys: rows[0].standbys, inRecovery: rows[0].in_recovery };
  } catch (err) {
    return { error: errorText(err) };
  }
}

/** ★ 無効にした人の名義では投稿しない (改善ループ 39、トリガーと同じ) */
export async function resolveWatchdogSender(userId: string): Promise<SenderContext | null> {
  return resolveActiveSender(userId);   // トリガーと共通 (services/autoPostLookup)
}

let firstTimer: NodeJS.Timeout | null = null;
let timer: NodeJS.Timeout | null = null;
const lastStates = new Map<string, string>();

/**
 * 見張りの結果の 1 行 (改善ループ 16 回目)。★ 止まった (down) は warn (以前は info で、気づくべきものが埋もれた)。
 * ★ 説明の改行は「 / 」に (業務メモの文面は改行のまま。ログだけ 1 行にする。2 行目が時刻も [tag] も無い行になっていた)
 */
export function watchdogLogLine(r: Pick<RunResult, 'id' | 'state' | 'detail' | 'posted'>): { level: 'info' | 'warn'; line: string } {
  const detail = r.detail.replace(/\s*\n\s*/g, ' / ');
  const line = `[watchdogs] ${r.id}: ${r.state} — ${detail}${r.posted ? ` (業務メモに ${r.posted === 'alert' ? '⚠' : '✅'} を投稿)` : ''}`;
  return { level: r.state === 'down' ? 'warn' : 'info', line };
}

async function tick(configPath: string, warned: { signature: string }): Promise<void> {
  const { config, warnings } = loadWatchdogs(configPath);
  // ★ 同じ warn を 5 分ごとに出さない。ただし内容が変わったら必ず出す
  const signature = warnings.join('|');
  if (signature !== warned.signature) {
    for (const w of warnings) logger.warn(`[watchdogs] ${w}`);
    warned.signature = signature;
  }
  if (!config) {
    // ★ 改善ループ 152: 設定が無い・読めない間も 1 時間に 1 行は残す (「設定なしで回っている」と「止まった」を記録で分ける)
    noteSummary('[watchdogs] 設定ファイルが無い・読めないので、何も見ていません');
    return;
  }
  const results = await runOnce(config, {
    now: new Date(),
    lastNotice: lastNoticeFromRoom,
    lastPostAt: lastPostAtFromRoom,
    heartbeatOf: heartbeatOfWatch,
    readBackup: readLatestBackupLog,
    pushTargets: pushTargetsFromDb,
    diskFree: diskFreeOf,
    replication: replicationOf,
    resolveSender: resolveWatchdogSender,
    post: postAsUser,
  });
  lastResults = { at: new Date().toISOString(), items: results.map((r) => ({ id: r.id, state: r.state })) };
  for (const r of results) {
    const { level, line } = watchdogLogLine(r);
    if (r.error) { logger.warn(`${line} / ★ ${r.error}`); continue; }
    // ★ 5 分ごとに同じ行を出さない。状態が変わったときと投稿したときだけ
    if (r.posted || lastStates.get(r.id) !== r.state) logger[level](line);
    lastStates.set(r.id, r.state);
  }
  // ★ 改善ループ 149: 1 時間に 1 回、見た数と状態の内訳を 1 行残す。状態が変わらない間は何も書かないので、
  //   「ずっと ok」と「見張りが止まった」が記録で区別できなかった (業務メモへは出さない。docs/09 §6 の「正常の定期報告を作らない」は部屋の話)
  noteSummary(watchdogSummaryLine(results));
}

/**
 * ★ 最後の 1 周の結果 (モニター画面の見張りのカード、docs/19 §4.4・§6.2、2026-12-17)。覚えるのは id と状態だけ
 *   (detail は業務メモの文面なので出さない)。再起動で消え、最初の周 (起動の少し後) までは null
 */
export interface LastWatchdogResults { at: string; items: Array<{ id: string; state: string }> }
let lastResults: LastWatchdogResults | null = null;
export function getLastWatchdogResults(): LastWatchdogResults | null { return lastResults; }
export function _setLastWatchdogResultsForTest(v: LastWatchdogResults | null): void { lastResults = v; }

let lastSummaryHour = -1;
/** 1 時間に 1 回だけ書く */
function noteSummary(line: string): void {
  const hour = Math.floor(Date.now() / 3_600_000);
  if (hour === lastSummaryHour) return;
  lastSummaryHour = hour;
  logger.info(line);
}

/** 1 周の結果を 1 行に (見た数と、状態ごとの数。down はどれかも) */
export function watchdogSummaryLine(results: Array<Pick<RunResult, 'id' | 'state'>>): string {
  const counts = new Map<string, number>();
  for (const r of results) counts.set(r.state, (counts.get(r.state) ?? 0) + 1);
  const parts = [...counts.entries()].map(([state, n]) => `${state} ${n}`).join('・');
  const down = results.filter((r) => r.state === 'down').map((r) => r.id);
  const failed = results.filter((r) => r.state === 'error').map((r) => r.id);   // ★ 改善ループ 162: 読めなかった見張りも名前を出す
  return `[watchdogs] ${results.length} 件を見ました (${parts || 'なし'})${down.length ? ` — down: ${down.join(', ')}` : ''}${failed.length ? ` — error: ${failed.join(', ')}` : ''}`;
}

/**
 * ポーリングを開始する。★ 設定ファイルが無くても回る (置いたら次の周から効く = 再起動不要)。
 * ★★ 起動は止めない —— 見張りの設定ミスで本体が上がらない方が高くつく。
 */
export function startWatchdogs(configPath: string = CONFIG_PATH): void {
  if (timer || firstTimer) return;
  const initial = loadWatchdogs(configPath);
  const warned = { signature: '' };
  const n = initial.config?.watches.filter((w) => w.enabled).length ?? 0;
  logger.info(`[watchdogs] ${n} 件を ${POLL_MS / 60_000} 分ごとに見ます${initial.config ? '' : ' (設定ファイルなし)'}`);
  // ★ 12-03 見直し A-5: 前の周が終わるまで次を始めない
  // ★ 改善ループ 149: 続けて 3 回 (15 分) 飛ばしたら warn。以前は周が固まっても debug だけで、見張りが止まったことが見えなかった
  const once = skipWhileRunning(() => tick(configPath, warned), skipNotice('watchdogs', 3, `${POLL_MS / 60_000} 分`, logger));
  const run = () => { once().catch((err) => logger.warn(`[watchdogs] 1 周が失敗しました: ${errorText(err)}`)); };
  firstTimer = setTimeout(() => { firstTimer = null; run(); }, FIRST_RUN_MS);
  firstTimer.unref();
  timer = setInterval(run, POLL_MS);
  timer.unref();
}

export function stopWatchdogs(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (timer) clearInterval(timer);
  firstTimer = null;
  timer = null;
  lastStates.clear();
}
