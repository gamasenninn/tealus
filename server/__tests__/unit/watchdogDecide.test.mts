/**
 * 見張り: 設定の読み込みと判定 (#595、docs/09)
 *
 * ★ 判定は時計を受け取る純関数。★★ 知らせるのは「変わったとき」だけ (§3.2):
 *   正常 → 異常 で 1 回、異常 → 正常 で 1 回。異常が続いても鳴らさない。
 */
import { loadWatchdogsFrom, markFor, type Watch, type RoomQuietWatch, type HeartbeatWatch } from '../../src/services/watchdogs.mts';
import { judgeRoomQuiet, judgeHeartbeat, judgeBackupLog, judgePushReach, judgeDiskFree, judgeReplication, decideNotice } from '../../src/services/watchdogDecide.mts';

const ROOM = '00000000-0000-0000-0000-000000000002';
const USER = '00000000-0000-0000-0000-000000000001';
const BOT = '00000000-0000-0000-0000-000000000003';
const jst = (s: string) => new Date(`${s}+09:00`);

const notify = { room_id: ROOM, room: '業務メモ', as_user_id: USER };
const callLog = {
  id: 'call-log', name: '通話履歴の取り込み', kind: 'room_quiet', room_id: ROOM, room: '通話履歴',
  from_user_ids: [BOT], max_quiet_minutes: 150, hours: '09:00-17:00', days: 'mon,tue,thu,fri,sat,sun', enabled: true,
};
const radio = {
  id: 'radio', name: '無線', kind: 'heartbeat', heartbeat: 'radio-sender', from_user_id: BOT,
  max_silence_minutes: 10, max_send_lag_minutes: 15, enabled: true,
};
const backup = { id: 'backup', name: 'バックアップ', kind: 'backup_log', dir: 'S:\\tealus-bak\\logs', enabled: true };

function load(watches: unknown[]) {
  const r = loadWatchdogsFrom({ notify, watches });
  if (r.warnings.length) throw new Error(`設定が不正: ${r.warnings.join()}`);
  return r.config!;
}
const one = (w: Record<string, unknown>): Watch => load([w]).watches[0];

describe('設定の読み込み', () => {
  it('3 種類を読める', () => {
    expect(load([callLog, radio, backup]).watches.map((w) => w.kind)).toEqual(['room_quiet', 'heartbeat', 'backup_log']);
  });

  it('★ 壊れた行は落とすが、必ず warn を返す (黙って減らさない)', () => {
    const r = loadWatchdogsFrom({ notify, watches: [callLog, { ...radio, max_silence_minutes: 0 }, { ...backup, kind: 'nope' }] });
    expect(r.config!.watches.map((w) => w.id)).toEqual(['call-log']);
    expect(r.warnings).toHaveLength(2);
  });

  it('★ 相手の決めた形を読む http_health は、もう受け付けない (docs/09 §0)', () => {
    const r = loadWatchdogsFrom({ notify, watches: [{ id: 'x', name: 'x', kind: 'http_health', url: 'http://localhost:9320/api/health', services: ['vox'] }] });
    expect(r.config!.watches).toEqual([]);
    expect(r.warnings[0]).toContain('http_health');
  });

  it('鼓動: 名前・送り手・閾値が要る。送り込みの遅れの閾値は省略できる', () => {
    expect(loadWatchdogsFrom({ notify, watches: [{ ...radio, heartbeat: 'a b' }] }).warnings).toHaveLength(1);
    expect(loadWatchdogsFrom({ notify, watches: [{ ...radio, from_user_id: 'x' }] }).warnings).toHaveLength(1);
    const { max_send_lag_minutes: _drop, ...noLag } = radio;
    expect((one(noLag) as HeartbeatWatch).max_send_lag_minutes).toBeUndefined();
  });

  it('稼働時間・曜日の書き間違いは warn', () => {
    expect(loadWatchdogsFrom({ notify, watches: [{ ...callLog, hours: '9-17' }] }).warnings).toHaveLength(1);
    expect(loadWatchdogsFrom({ notify, watches: [{ ...callLog, days: 'mon,xyz' }] }).warnings).toHaveLength(1);
  });

  it('★ id の重複は後の行を落とす (印から前回の状態を引けなくなる)', () => {
    const r = loadWatchdogsFrom({ notify, watches: [radio, { ...radio, name: '二つ目' }] });
    expect(r.config!.watches).toHaveLength(1);
    expect(r.warnings[0]).toContain('重複');
  });

  it('notify が無ければ全体を使わない (知らせる先が無い)', () => {
    const r = loadWatchdogsFrom({ watches: [radio] });
    expect(r.config).toBeNull();
    expect(r.warnings[0]).toContain('notify');
  });

  it('印はルームトリガーと別の語 (トリガーの「前回撃った時刻」に混ざらない)', () => {
    expect(markFor('radio')).toBe('— 見張り (watchdogs: radio)');
    expect(markFor('radio')).not.toContain('room-triggers');
  });
});

describe('room_quiet', () => {
  const w = one(callLog) as RoomQuietWatch;

  it('稼働時間の中で、最後の投稿から閾値以内なら ok', () => {
    expect(judgeRoomQuiet(w, jst('2026-10-13T10:00:00'), jst('2026-10-13T12:00:00')).state).toBe('ok');
  });

  it('閾値を超えたら down。最後の投稿の時刻を添える', () => {
    const o = judgeRoomQuiet(w, jst('2026-10-13T09:30:00'), jst('2026-10-13T12:01:00'));
    expect(o.state).toBe('down');
    expect(o.detail).toContain('150 分');
    expect(o.detail).toContain('10-13 09:30');
  });

  it('★ 稼働時間に入ったら稼働開始から数える (前夜の投稿から数えると毎朝鳴る)', () => {
    expect(judgeRoomQuiet(w, jst('2026-10-12T16:55:00'), jst('2026-10-13T11:00:00')).state).toBe('ok');
    expect(judgeRoomQuiet(w, jst('2026-10-12T16:55:00'), jst('2026-10-13T11:31:00')).state).toBe('down');
  });

  it('稼働時間の外・定休日は判定しない (skip)', () => {
    expect(judgeRoomQuiet(w, null, jst('2026-10-13T20:00:00')).state).toBe('skip');
    expect(judgeRoomQuiet(w, null, jst('2026-10-13T08:59:00')).state).toBe('skip');
    expect(judgeRoomQuiet(w, null, jst('2026-10-14T12:00:00')).state).toBe('skip'); // 水曜
  });

  it('投稿が 1 件も無ければ、稼働開始から数える', () => {
    expect(judgeRoomQuiet(w, null, jst('2026-10-13T11:00:00')).state).toBe('ok');
    const o = judgeRoomQuiet(w, null, jst('2026-10-13T11:31:00'));
    expect(o.state).toBe('down');
    expect(o.detail).toContain('なし');
  });
});

describe('room_quiet の続けて見る形 (hours・days を省く) と語の絞り (2026-11-26 BD 毎晩の見張り)', () => {
  // 毎晩 1 回の報告が 26 時間出なければ ⚠。稼働時間で日ごとに切ると 24 時間を超えて数えられない
  const bd = {
    id: 'bd-nightly', name: 'BD 毎晩の焼き', kind: 'room_quiet', room_id: ROOM, room: '業務メモ',
    from_user_ids: [BOT], max_quiet_minutes: 26 * 60, content_contains: 'BD 毎晩', enabled: true,
  };
  const w = one(bd) as RoomQuietWatch;

  it('読める: 稼働時間なし = 続けて見る、語の絞りを持つ', () => {
    expect(w.continuous).toBe(true);
    expect(w.content_contains).toBe('BD 毎晩');
  });

  it('★ 日をまたいで数える: 昨夜 21:04 の報告から 26 時間以内は ok、超えたら down', () => {
    expect(judgeRoomQuiet(w, jst('2026-11-25T21:04:00'), jst('2026-11-26T23:00:00')).state).toBe('ok');
    const o = judgeRoomQuiet(w, jst('2026-11-25T21:04:00'), jst('2026-11-26T23:05:00'));
    expect(o.state).toBe('down');
    expect(o.detail).toContain('1560 分');
    expect(o.detail).toContain('「BD 毎晩」');
  });

  it('★ 一度も無ければ down (見ていないものを正常と言わない)', () => {
    const o = judgeRoomQuiet(w, null, jst('2026-11-26T12:00:00'));
    expect(o.state).toBe('down');
    expect(o.detail).toContain('なし');
  });

  it('hours と days は両方書くか両方省く (片方だけは書き間違いとして warn)', () => {
    expect(loadWatchdogsFrom({ notify, watches: [{ ...bd, hours: '09:00-17:00' }] }).warnings).toHaveLength(1);
    expect(loadWatchdogsFrom({ notify, watches: [{ ...bd, content_contains: '  ' }] }).warnings).toHaveLength(1);
  });

  it('今までの形 (稼働時間あり) は続けて見ない・語の絞りなし', () => {
    const c = one(callLog) as RoomQuietWatch;
    expect(c.continuous).toBe(false);
    expect(c.content_contains).toBeUndefined();
  });
});

describe('heartbeat', () => {
  const w = one(radio) as HeartbeatWatch;
  const now = jst('2026-10-13T12:00:00');
  const hb = (lastSeen: string, info: Record<string, unknown> = {}) => ({ last_seen: jst(lastSeen), info });

  it('鼓動が閾値以内に来ていれば ok', () => {
    expect(judgeHeartbeat(w, hb('2026-10-13T11:59:00'), now).state).toBe('ok');
  });

  it('鼓動が閾値を超えて来なければ down。最後の時刻を添える', () => {
    const o = judgeHeartbeat(w, hb('2026-10-13T11:49:00'), now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('10 分');
    expect(o.detail).toContain('10-13 11:49');
  });

  it('一度も来ていなければ down (★ 見ていないものを正常と言わない)', () => {
    const o = judgeHeartbeat(w, null, now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('一度も');
  });

  it('★ 鼓動は来ていても、最新のファイルを送っていなければ down (生きているが働いていない)', () => {
    const o = judgeHeartbeat(w, hb('2026-10-13T11:59:00', {
      latest_file_at: jst('2026-10-13T11:40:00').toISOString(),
      last_sent_at: jst('2026-10-13T11:20:00').toISOString(),
    }), now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('送っていません');
  });

  it('遅れが閾値以内・時刻が無い・壊れている は遅れとして扱わない', () => {
    const fresh = '2026-10-13T11:59:00';
    expect(judgeHeartbeat(w, hb(fresh, {
      latest_file_at: jst('2026-10-13T11:40:00').toISOString(), last_sent_at: jst('2026-10-13T11:30:00').toISOString(),
    }), now).state).toBe('ok');
    expect(judgeHeartbeat(w, hb(fresh, { latest_file_at: 'x', last_sent_at: null }), now).state).toBe('ok');
  });

  // ★ 2026-11-01 (docs/09 §3.2): 部品が自分で「働けない」と分かるときは info.problem に一文を入れる
  it('★ 鼓動は来ていても、info.problem があれば down。文をそのまま添える', () => {
    const o = judgeHeartbeat(w, hb('2026-10-13T11:59:00', { problem: '会話モードの tealus の道具がつながっていません' }), now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('動いてはいますが');
    expect(o.detail).toContain('会話モードの tealus の道具がつながっていません');
  });

  it('info.problem が空・文字列でないときは問題として扱わない', () => {
    expect(judgeHeartbeat(w, hb('2026-10-13T11:59:00', { problem: '' }), now).state).toBe('ok');
    expect(judgeHeartbeat(w, hb('2026-10-13T11:59:00', { problem: null }), now).state).toBe('ok');
    expect(judgeHeartbeat(w, hb('2026-10-13T11:59:00', { problem: 1 }), now).state).toBe('ok');
  });

  it('★ 鼓動が止まっていれば、problem より「来ていない」を先に言う', () => {
    const o = judgeHeartbeat(w, hb('2026-10-13T11:49:00', { problem: 'x' }), now);
    expect(o.detail).toContain('来ていません');
  });

  it('遅れの閾値を書いていなければ、遅れは見ない', () => {
    const { max_send_lag_minutes: _drop, ...noLag } = radio;
    const w2 = one(noLag) as HeartbeatWatch;
    expect(judgeHeartbeat(w2, hb('2026-10-13T11:59:00', {
      latest_file_at: jst('2026-10-13T11:40:00').toISOString(), last_sent_at: jst('2026-10-13T10:00:00').toISOString(),
    }), now).state).toBe('ok');
  });
});

describe('backup_log', () => {
  it('ok なら ok、それ以外は down', () => {
    expect(judgeBackupLog({ kind: 'ok', name: 'backup-20261013.log', hours: 8 }).state).toBe('ok');
    expect(judgeBackupLog({ kind: 'bad', name: 'backup-20261011.log', hours: 56, why: '26 時間より古い' }).state).toBe('down');
    expect(judgeBackupLog({ kind: 'none' }).state).toBe('down');
    expect(judgeBackupLog({ kind: 'read-error', error: 'EACCES' }).detail).toContain('EACCES');
  });

  it('★ 実行中は skip (状態を変えない。実行中の 1 分を ⚠ にも ✅ にもしない)', () => {
    const o = judgeBackupLog({ kind: 'running', name: 'backup-20261101.log' });
    expect(o.state).toBe('skip');
    expect(o.detail).toContain('実行中');
  });
});

describe('decideNotice — 変わったときだけ知らせる', () => {
  const w = one(radio);
  const now = jst('2026-10-13T12:00:00');
  const down = { state: 'down' as const, detail: '鼓動が 10 分を超えて来ていません (最後の鼓動: 10-13 11:40)' };
  const ok = { state: 'ok' as const, detail: '鼓動が来ています (最後の鼓動: 10-13 12:00)' };

  it('正常 → 異常 (前回の知らせ無し) で ⚠ を出す。2 行目に印', () => {
    const d = decideNotice(w, down, null, now);
    expect(d.kind).toBe('alert');
    const lines = d.body!.split('\n');
    expect(lines[0]).toMatch(/^⚠ 無線 が止まっているようです/);
    expect(lines[1]).toBe(markFor('radio'));
    expect(d.body).toContain('鼓動が 10 分');
  });

  it('★ 異常が続いても鳴らさない (前回が ⚠)', () => {
    expect(decideNotice(w, down, { kind: 'alert', at: jst('2026-10-13T11:00:00') }, now).kind).toBeNull();
  });

  it('異常 → 正常 で ✅ を出す。止まっていた時間を添える', () => {
    const d = decideNotice(w, ok, { kind: 'alert', at: jst('2026-10-13T10:35:00') }, now);
    expect(d.kind).toBe('recover');
    expect(d.body!.split('\n')[0]).toBe('✅ 無線 が戻りました (約 1 時間 25 分止まっていました)');
    expect(d.body!.split('\n')[1]).toBe(markFor('radio'));
  });

  // ★ 改善ループ 36: 鼓動は来ているが働けない (info.problem・送り遅れ) とき、「止まっている」「止まっていました」と言っていた
  it('★ 動いてはいるが働けない (degraded) ときは「働けていないようです」/ 戻ったら「働けていませんでした」', () => {
    const degraded = { state: 'down' as const, detail: '動いてはいますが、会話モードの tealus の道具がつながっていません', degraded: true as const };
    const a = decideNotice(w, degraded, null, now);
    expect(a.body!.split('\n')[0]).toBe('⚠ 無線 が働けていないようです');
    const b = decideNotice(w, ok, { kind: 'alert', at: jst('2026-10-13T11:50:00'), degraded: true }, now);
    expect(b.body!.split('\n')[0]).toBe('✅ 無線 が戻りました (約 10 分働けていませんでした)');
  });

  it('★ info.problem と送り遅れの down には degraded が付く。鼓動が来ていない down には付かない', () => {
    expect(judgeHeartbeat(one(radio) as HeartbeatWatch, { last_seen: jst('2026-10-13T11:59:00'), info: { problem: 'x' } } as never, now))
      .toMatchObject({ state: 'down', degraded: true });
    expect(judgeHeartbeat(one(radio) as HeartbeatWatch, { last_seen: jst('2026-10-13T10:00:00'), info: {} } as never, now))
      .not.toHaveProperty('degraded');
  });

  it('正常が続く・前回が ✅ で正常 は何もしない', () => {
    expect(decideNotice(w, ok, null, now).kind).toBeNull();
    expect(decideNotice(w, ok, { kind: 'recover', at: now }, now).kind).toBeNull();
  });

  it('前回 ✅ のあとにまた止まったら、もう一度 ⚠', () => {
    expect(decideNotice(w, down, { kind: 'recover', at: jst('2026-10-13T11:00:00') }, now).kind).toBe('alert');
  });

  it('skip は状態を変えない (⚠ のまま夜を越す)', () => {
    const skip = { state: 'skip' as const, detail: '稼働時間の外' };
    expect(decideNotice(w, skip, { kind: 'alert', at: now }, now).kind).toBeNull();
    expect(decideNotice(w, skip, null, now).kind).toBeNull();
  });
});

// ★ 4 つ目の見方 push_reach (docs/09 §3.6、2026-10-16): 通知の宛先が 0 本の人
describe('push_reach — 設定', () => {
  const pushWatch = { id: 'push', name: 'プッシュ通知', kind: 'push_reach', enabled: true };

  it('日数と外す人は省略できる (既定 30 日・外す人なし)', () => {
    const w = one(pushWatch);
    expect(w).toMatchObject({ kind: 'push_reach', active_within_days: 30, exclude_user_ids: [] });
  });

  it('日数が正の数でない・外す人が UUID の配列でないのは warn', () => {
    expect(loadWatchdogsFrom({ notify, watches: [{ ...pushWatch, active_within_days: 0 }] }).warnings[0]).toContain('active_within_days');
    expect(loadWatchdogsFrom({ notify, watches: [{ ...pushWatch, exclude_user_ids: ['x'] }] }).warnings[0]).toContain('exclude_user_ids');
  });
});

describe('push_reach — 判定 (人ごと)', () => {
  const now = jst('2026-10-16T13:00:00');
  const target = {
    user_id: USER, display_name: '田中', active_subs: 0, total_subs: 1,
    last_lost_at: jst('2026-10-13T15:18:00'), last_read_at: jst('2026-10-16T09:00:00'),
  };

  it('有効な宛先が 1 本以上なら ok', () => {
    expect(judgePushReach({ ...target, active_subs: 1 }, 30, now).state).toBe('ok');
  });

  it('★ 0 本なら down。最後の宛先が無効になった時刻と、直し方を添える', () => {
    const o = judgePushReach(target, 30, now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('10-13 15:18');
    expect(o.detail).toContain('この端末で通知を受け取る');
    // ★ 改善ループ 40: iPhone の Safari で開いたままだとボタン自体が出ない。業務メモに本人がいないこともあるので、伝える人を書く
    expect(o.detail).toContain('ホーム画面');
    expect(o.detail).toContain('伝えて');
  });

  it('★ ログアウトで外した宛先は行ごと消えて時刻が残らない。そう読めるように書く (2026-10-27 改善ループ 17 回目)', () => {
    // 田中太郎さん: 00:00 に 1 本が 410、00:04 のログアウトでもう 1 本が消えた。便は「最後の宛先が無効になったのは 00:00」と言っていた
    const o = judgePushReach(target, 30, now);
    expect(o.detail).not.toContain('最後の宛先が無効になったのは');
    expect(o.detail).toContain('ログアウト');
    const never = judgePushReach({ ...target, total_subs: 0, last_lost_at: null }, 30, now);
    expect(never.detail).toContain('ログアウト');
  });

  it('★ 無効になった時刻が分からない (10-16 以前の行) ときは時刻を書かない', () => {
    const o = judgePushReach({ ...target, last_lost_at: null }, 30, now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('以前の宛先はすべて無効');
    expect(o.detail).not.toContain('一度も');
  });

  it('一度も登録が無ければ、そう書く', () => {
    const o = judgePushReach({ ...target, total_subs: 0, last_lost_at: null }, 30, now);
    expect(o.state).toBe('down');
    expect(o.detail).toContain('一度も');
  });

  it('★ 直近の日数に何も読んでいない人は判定しない (知らせても本人が見ない)', () => {
    expect(judgePushReach({ ...target, last_read_at: jst('2026-09-10T09:00:00') }, 30, now).state).toBe('skip');
    expect(judgePushReach({ ...target, last_read_at: null }, 30, now).state).toBe('skip');
  });
});

describe('disk_free — メディアの置き場の空き (2026-10-31 小野さん判断 2、docs/09 §3.7)', () => {
  const disk = { id: 'media-disk', name: 'メディアの置き場の空き容量', kind: 'disk_free', path: 'C:/app/tealus-media', min_free_gb: 100, enabled: true };
  const GB = 1024 ** 3;

  it('設定を読める。path と正の min_free_gb が要る', () => {
    expect(one(disk).kind).toBe('disk_free');
    expect(loadWatchdogsFrom({ notify, watches: [{ ...disk, path: '' }] }).warnings).toHaveLength(1);
    expect(loadWatchdogsFrom({ notify, watches: [{ ...disk, min_free_gb: 0 }] }).warnings).toHaveLength(1);
  });

  it('★★ 空きが下限以上なら正常、下限を切ったら異常 (今の空きと下限を添える)', () => {
    const w = one(disk) as Parameters<typeof judgeDiskFree>[0];
    expect(judgeDiskFree(w, { freeBytes: 207 * GB }).state).toBe('ok');
    const down = judgeDiskFree(w, { freeBytes: 99.4 * GB });
    expect(down.state).toBe('down');
    expect(down.detail).toContain('99.4 GB');
    expect(down.detail).toContain('100 GB');
  });

  it('★ 置き場を読めないときは異常 (読めないことを添える)', () => {
    const w = one(disk) as Parameters<typeof judgeDiskFree>[0];
    const r = judgeDiskFree(w, { error: 'ENOENT' });
    expect(r.state).toBe('down');
    expect(r.detail).toContain('ENOENT');
  });

  it('★ 文は「止まっているようです」ではなく「少なくなっています」', () => {
    const w = one(disk);
    const alert = decideNotice(w, { state: 'down', detail: 'x' }, null, jst('2026-10-31T12:00:00'));
    expect(alert.body).toContain('⚠ メディアの置き場の空き容量 が少なくなっています');
    const back = decideNotice(w, { state: 'ok', detail: 'x' }, { kind: 'alert', at: jst('2026-10-31T11:00:00') }, jst('2026-10-31T12:00:00'));
    expect(back.body).toContain('✅ メディアの置き場の空き容量 が戻りました');
    expect(back.body).not.toContain('止まっていました');
  });

  it('★ 置き場を読めないときは「少なくなっています」と言わない (改善ループ 33)', () => {
    const w = one(disk);
    const obs = judgeDiskFree(w as Parameters<typeof judgeDiskFree>[0], { error: 'ENOENT' });
    const alert = decideNotice(w, obs, null, jst('2026-10-31T12:00:00'));
    expect(alert.body).toContain('⚠ メディアの置き場の空き容量 を読めません');
    expect(alert.body).not.toContain('少なくなっています');
  });
});

describe('replication — 待機機への DB の写し (2026-12-11 小野さん OK、docs/09 §3.8、#685)', () => {
  const repl = { id: 'db-replica', name: '待機機への DB の写し', kind: 'replication', min_standbys: 1, alert_after: 2, enabled: true };

  it('設定を読める。min_standbys は省けば 1、書くなら正の整数', () => {
    expect(one(repl)).toMatchObject({ kind: 'replication', min_standbys: 1, alert_after: 2 });
    const { min_standbys: _omit, ...noMin } = repl;
    expect(one(noMin)).toMatchObject({ min_standbys: 1 });
    expect(loadWatchdogsFrom({ notify, watches: [{ ...repl, min_standbys: 0 }] }).warnings).toHaveLength(1);
    expect(loadWatchdogsFrom({ notify, watches: [{ ...repl, min_standbys: 1.5 }] }).warnings).toHaveLength(1);
  });

  it('★★ つながっている待機が足りれば正常、足りなければ異常 (数と下限を添える)', () => {
    const w = one(repl) as Parameters<typeof judgeReplication>[0];
    expect(judgeReplication(w, { standbys: 1, inRecovery: false }).state).toBe('ok');
    const down = judgeReplication(w, { standbys: 0, inRecovery: false });
    expect(down.state).toBe('down');
    expect(down.detail).toContain('0');
    expect(down.detail).toContain('1');
  });

  it('★ 読むだけの本体 (待機側) では判定しない (待機に待機はいない)', () => {
    const w = one(repl) as Parameters<typeof judgeReplication>[0];
    expect(judgeReplication(w, { standbys: 0, inRecovery: true }).state).toBe('skip');
  });

  it('★ DB を読めないときは異常にしない = 投げて、見張りの記録 (warn) にだけ出す (docs/09 §3.5。業務メモにエラー文を載せない、改善ループ 158)', () => {
    const w = one(repl) as Parameters<typeof judgeReplication>[0];
    expect(() => judgeReplication(w, { error: 'connection refused' })).toThrow(/connection refused/);
  });

  it('★ 文は「止まっているようです」(止まった写しなので)', () => {
    const w = one(repl);
    const alert = decideNotice(w, { state: 'down', detail: 'x' }, null, jst('2026-12-11T12:00:00'));
    expect(alert.body).toContain('⚠ 待機機への DB の写し が止まっているようです');
  });
});
