/**
 * 見張り: 判定 (#595、docs/09 §3)
 *
 * ★ どれも時計と観測を受け取る純関数。DB・HTTP・ファイルは watchdogRunner が持ってくる。
 * ★★ 知らせるのは「変わったとき」だけ (§3.2): 正常 → 異常 で ⚠ を 1 回、異常 → 正常 で ✅ を 1 回。
 */
import type { BackupAssessment } from './backupLog.mts';
import type { Heartbeat } from './heartbeats.mts';
import { markFor, type DiskFreeWatch, type HeartbeatWatch, type ReplicationWatch, type RoomQuietWatch, type Watch } from './watchdogs.mts';

export type Observation =
  | { state: 'ok'; detail: string }
  /** ★ unreadable: 測れなかった (量が足りないのとは別。disk_free の文を分けるため、改善ループ 33) */
  | { state: 'down'; detail: string; unreadable?: true;
      /** ★ degraded: 鼓動は来ているが働けない (info.problem・送り遅れ)。「止まっている」と言わないため (改善ループ 36) */
      degraded?: true }
  /** 判定しない (稼働時間の外など)。★ 状態を変えない = ⚠ のまま夜を越す */
  | { state: 'skip'; detail: string };

export interface LastNotice {
  kind: 'alert' | 'recover';
  at: Date;
  /** 前の ⚠ が「働けていない」だったか (✅ の文を合わせる) */
  degraded?: boolean;
}

/** ⚠ の 1 行目の言い方。★ 前回の知らせ (業務メモの投稿) から degraded を読み戻すのにも使う */
export const DEGRADED_PHRASE = 'が働けていないようです';

const JST_OFFSET_MS = 9 * 3_600_000;

/** JST の「その日の 0 時からの分」と曜日と、その日の 0 時 (UTC の Date) */
function jstClock(now: Date): { minute: number; day: number; midnight: Date } {
  const j = new Date(now.getTime() + JST_OFFSET_MS);
  const minute = j.getUTCHours() * 60 + j.getUTCMinutes();
  const midnight = new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - JST_OFFSET_MS);
  return { minute, day: j.getUTCDay(), midnight };
}

/** JST の "MM-DD HH:MM" */
function formatJst(d: Date): string {
  const j = new Date(d.getTime() + JST_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(j.getUTCMonth() + 1)}-${p(j.getUTCDate())} ${p(j.getUTCHours())}:${p(j.getUTCMinutes())}`;
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} 分`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} 時間` : `${h} 時間 ${m} 分`;
}

/**
 * 部屋に、指定した送り手の投稿が来ているか。
 *
 * ★ 稼働時間の外・稼働しない曜日は判定しない (夜は静かなのが正常)。
 * ★★ 稼働時間に入ったら**稼働開始の時刻から**数える。前夜の最後の投稿から数えると毎朝鳴る (§3.1)。
 */
export function judgeRoomQuiet(w: RoomQuietWatch, lastPostAt: Date | null, now: Date): Observation {
  const what = `${w.room || '部屋'} に${w.content_contains ? `「${w.content_contains}」を含む` : ''}投稿`;
  if (w.continuous) {
    // ★ 続けて見る (2026-11-26): 最後の投稿から数える。一度も無ければ down (見ていないものを正常と言わない)
    if (!lastPostAt) return { state: 'down', detail: `${what}が一度もありません (最後の投稿: なし)` };
    const quietC = Math.floor((now.getTime() - lastPostAt.getTime()) / 60_000);
    const lastC = formatJst(lastPostAt);
    if (quietC > w.max_quiet_minutes) return { state: 'down', detail: `${what}が ${w.max_quiet_minutes} 分を超えてありません (最後の投稿: ${lastC})` };
    return { state: 'ok', detail: `${what}が来ています (最後の投稿: ${lastC})` };
  }
  const { minute, day, midnight } = jstClock(now);
  if (!w.days.includes(day) || minute < w.start_minute || minute >= w.end_minute) {
    return { state: 'skip', detail: '稼働時間の外' };
  }
  const windowStart = new Date(midnight.getTime() + w.start_minute * 60_000);
  const from = lastPostAt && lastPostAt > windowStart ? lastPostAt : windowStart;
  const quiet = Math.floor((now.getTime() - from.getTime()) / 60_000);
  const last = lastPostAt ? formatJst(lastPostAt) : 'なし';
  if (quiet > w.max_quiet_minutes) {
    return { state: 'down', detail: `${w.room || '部屋'} に ${w.max_quiet_minutes} 分を超えて投稿がありません (最後の投稿: ${last})` };
  }
  return { state: 'ok', detail: `${w.room || '部屋'} に投稿が来ています (最後の投稿: ${last})` };
}

function parseTime(v: unknown): Date | null {
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Tealus の部品の鼓動 (docs/09 §3.2)。
 *
 * ★ 一度も来ていないのは異常 (見ていないものを正常と言わない)。
 * ★★ 鼓動が来ていても、`info` の「最新のファイル」が「最後に送った時刻」より閾値を超えて新しければ異常
 *   (生きているが働いていない。10-12 の #582・#587 はこの形だった)。時刻が無い・壊れているときは遅れとして扱わない。
 */
export function judgeHeartbeat(w: HeartbeatWatch, hb: Heartbeat | null, now: Date): Observation {
  if (!hb) return { state: 'down', detail: `鼓動 (${w.heartbeat}) が一度も届いていません` };
  const silent = Math.floor((now.getTime() - hb.last_seen.getTime()) / 60_000);
  const last = formatJst(hb.last_seen);
  if (silent > w.max_silence_minutes) {
    return { state: 'down', detail: `鼓動が ${w.max_silence_minutes} 分を超えて来ていません (最後の鼓動: ${last})` };
  }
  // ★ 部品が自分で「働けない」と分かるときに入れる一文 (docs/09 §3.2、2026-11-01)。本体は解釈せず、そのまま添える
  const problem = hb.info.problem;
  if (typeof problem === 'string' && problem.trim() !== '') {
    return { state: 'down', detail: `動いてはいますが、${problem.trim()} (最後の鼓動: ${last})`, degraded: true };
  }
  if (w.max_send_lag_minutes !== undefined) {
    const latest = parseTime(hb.info.latest_file_at);
    const sent = parseTime(hb.info.last_sent_at);
    if (latest && sent) {
      const lag = Math.floor((latest.getTime() - sent.getTime()) / 60_000);
      if (lag > w.max_send_lag_minutes) {
        return {
          state: 'down',
          detail: `動いてはいますが、最新のファイル (${formatJst(latest)}) を送っていません (最後に送ったのは ${formatJst(sent)})`,
          degraded: true,
        };
      }
    }
  }
  return { state: 'ok', detail: `鼓動が来ています (最後の鼓動: ${last})` };
}

/** push_reach の 1 人ぶんの観測 (watchdogRunner が DB から持ってくる) */
export interface PushTarget {
  user_id: string;
  display_name: string;
  /** 今有効な宛先の数 */
  active_subs: number;
  /** これまでの宛先の数 (無効も含む)。0 = 一度も登録が無い */
  total_subs: number;
  /** 最後に宛先が無効になった時刻 (無ければ null) */
  last_lost_at: Date | null;
  /** 最後に何かを読んだ時刻 (`room_read_cursors.last_read_at` の最大)。★ users.last_seen_at は更新されていない */
  last_read_at: Date | null;
}

/**
 * 通知の宛先が 0 本の人 (docs/09 §3.6)。
 *
 * ★ 送信の失敗率を見ても見つからない —— **送っていないものは失敗として数えられない**。
 * ★ 直近 `activeWithinDays` 日に何も読んでいない人は判定しない (知らせても本人が見ない)。
 */
export function judgePushReach(t: PushTarget, activeWithinDays: number, now: Date): Observation {
  if (!t.last_read_at || now.getTime() - t.last_read_at.getTime() > activeWithinDays * 86_400_000) {
    return { state: 'skip', detail: `直近 ${activeWithinDays} 日に使っていない` };
  }
  if (t.active_subs > 0) return { state: 'ok', detail: `通知の宛先が ${t.active_subs} 本あります` };
  // ★ 無効にした時刻は 10-16 から残している。それ以前の行は時刻が分からない (last_lost_at = null) ので書かない
  // ★ ログアウトで外した宛先は行ごと消える (#508) ので、ここには数も時刻も出ない。「最後の宛先が無効になったのは」と書くと、
  //   ログアウトより前の別の宛先の時刻を最後と読ませてしまう (2026-10-27 田中太郎さん: 00:00 の 410 を書き、00:04 のログアウトが見えなかった)
  const why = t.total_subs === 0
    ? '通知の宛先がありません (一度も登録していないか、ログアウトで外れました)'
    : t.last_lost_at
      ? `通知の宛先が 0 本です (送れなくなった記録の最後は ${formatJst(t.last_lost_at)}。ログアウトで外した宛先はここに出ません)`
      : '通知の宛先が 0 本です (以前の宛先はすべて無効になっているか、ログアウトで外れました)';
  return {
    state: 'down',
    // ★ 改善ループ 40: 業務メモに本人がいないことが多いので「伝えてください」と書く。iPhone は Safari で開いたままだとボタン自体が出ない
    detail: `${why}。この人には通知が 1 件も届きません。本人に伝えてください。\n直し方: 本人の端末で Tealus を開き、プロフィールの「この端末で通知を受け取る」を押す (iPhone は Safari でなく、ホーム画面に追加した Tealus から開く)`,
  };
}

export function judgeBackupLog(a: BackupAssessment): Observation {
  switch (a.kind) {
    case 'ok': return { state: 'ok', detail: `最後のバックアップ: ${a.name} (${a.hours} 時間前に成功)` };
    case 'bad': return { state: 'down', detail: `最後のバックアップの記録: ${a.name} (${a.hours} 時間前) — ${a.why}` };
    // ★ 実行中は判定しない (状態を変えない)。次の周回で終わっていれば ok / bad が出る
    case 'running': return { state: 'skip', detail: `バックアップの実行中 (${a.name})` };
    case 'none': return { state: 'down', detail: 'バックアップの記録が 1 つもありません' };
    case 'read-error': return { state: 'down', detail: `バックアップの記録の置き場を読めません (${a.error})` };
  }
}

/** 置き場の空き。読めなければ error */
export type DiskRead = { freeBytes: number } | { error: string };

const GB = 1024 ** 3;

/** メディアの置き場の空き (docs/09 §3.7)。★ 下限は人が決めて設定に書く (§6 閾値の自動学習はしない) */
export function judgeDiskFree(w: Pick<DiskFreeWatch, 'path' | 'min_free_gb'>, d: DiskRead): Observation {
  if ('error' in d) return { state: 'down', detail: `${w.path} の空きを読めません (${d.error})`, unreadable: true };
  const free = `${(Math.floor((d.freeBytes / GB) * 10) / 10).toFixed(1)} GB`;
  return d.freeBytes >= w.min_free_gb * GB
    ? { state: 'ok', detail: `${w.path} の空き: ${free} (下限 ${w.min_free_gb} GB)` }
    : { state: 'down', detail: `${w.path} の空き: ${free} (下限 ${w.min_free_gb} GB を切りました)` };
}

/** 主系の DB に聞いた写しの状態 (docs/09 §3.8) */
export type ReplicationRead = { standbys: number; inRecovery: boolean } | { error: string };

/**
 * 待機機への DB の写し (docs/09 §3.8、#685)。つながっている待機の数を見る。
 * ★ 遅れは見ない (本体の口座に pg_read_all_stats が無く、止まるときは「切れる」形なので数で足りる)
 * ★ 読むだけの本体 (待機側) では判定しない
 */
export function judgeReplication(w: ReplicationWatch, r: ReplicationRead): Observation {
  // ★ 改善ループ 158: 読めないのは見張り自身の不具合 (§3.5) なので投げる → runOnce が記録 (warn) にだけ出す。
  //   以前は down にしていたので、2 回続くと業務メモに ⚠ とエラー文 (接続先が入りうる) が出ていた
  if ('error' in r) throw new Error(`写しの状態を DB から読めません: ${r.error}`);
  if (r.inRecovery) return { state: 'skip', detail: 'この本体は読むだけ (待機側) なので見ない' };
  const what = `つながっている待機: ${r.standbys} (下限 ${w.min_standbys})`;
  return r.standbys >= w.min_standbys ? { state: 'ok', detail: what } : { state: 'down', detail: what };
}

/** 投稿するか、するなら本文。★ 2 行目に印 (docs/09 §5、ルームトリガー §10 と同じ理由) */
export function decideNotice(
  w: Pick<Watch, 'id' | 'name'> & { kind?: Watch['kind'] },
  obs: Observation,
  last: LastNotice | null,
  now: Date,
): { kind: 'alert' | 'recover' | null; body: string | null } {
  const wasDown = last?.kind === 'alert';
  // ★ 空き容量は止まったのではないので「少なくなっています」(docs/09 §3.7)
  const amount = w.kind === 'disk_free';
  if (obs.state === 'down' && !wasDown) {
    const what = amount ? (obs.unreadable ? 'を読めません' : 'が少なくなっています')
      : obs.degraded ? DEGRADED_PHRASE : 'が止まっているようです';
    return { kind: 'alert', body: `⚠ ${w.name} ${what}\n${markFor(w.id)}\n${obs.detail}` };
  }
  if (obs.state === 'ok' && wasDown && amount) {
    return { kind: 'recover', body: `✅ ${w.name} が戻りました\n${markFor(w.id)}\n${obs.detail}` };
  }
  if (obs.state === 'ok' && wasDown) {
    const minutes = Math.max(0, Math.round((now.getTime() - last.at.getTime()) / 60_000));
    return {
      kind: 'recover',
      body: `✅ ${w.name} が戻りました (約 ${formatDuration(minutes)}${last.degraded ? '働けていませんでした' : '止まっていました'})\n${markFor(w.id)}\n${obs.detail}`,
    };
  }
  return { kind: null, body: null };
}
