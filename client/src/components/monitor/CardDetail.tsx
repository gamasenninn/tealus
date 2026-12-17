/**
 * docs/19 §4.5 カードの詳細 — カードを押すと右上 (会話の窓と同じ場所) に出る。
 * ★ 読むだけ (§9)。書く・済みにする道具は置かない
 * ★ 見える範囲は増やさない: カードと同じ summary (その人の範囲・管理者だけの項は管理者だけ) と、タスクはチャットと同じ自分の分
 * ★ 中身は開くたびに作り直す (ためない)
 */
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../services/api';
import type { Task } from '../../types';
import { roomColor, displayText, type MonitorMessage } from './monitorLogic';
import {
  healthItems, isWatchAbnormal, isTeamAbnormal, voiceRowsByState, tasksByDue, tasksByRoom, teamState, postsChart, periodChart, type LongRange, type MonitorPosts,
  type AgentRun, type CardKey, type MonitorSummary,
} from './cardsLogic';

export const CARD_TITLE: Record<CardKey, string> = {
  health: '動いているもの', watch: '見張り', ai: 'AI が今やっていること', rooms: '今日の部屋',
  voice: '声', courier: '班の便', tasks: 'タスク', week: '今週の投稿',
};

const STATE_DOT: Record<string, string> = { ok: 'ok', bad: 'bad', unknown: 'warn', down: 'bad', error: 'bad', warn: 'warn', skip: 'off' };
const STATE_LABEL: Record<string, string> = { ok: '○', bad: '×', unknown: '不明', down: '止まっている', error: '読めない', skip: '休み' };
const time = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 8)}`;
};

interface Props {
  k: CardKey;
  summary: MonitorSummary;
  stale: boolean;
  aiRuns: ReadonlyMap<string, AgentRun>;
  rows: readonly MonitorMessage[];
  roomName: (roomId: string) => string;
  onRoom: (roomId: string) => void;
  onRow: (m: MonitorMessage) => void;
  onClose: () => void;
}

export function CardDetail({ k, summary: s, stale, aiRuns, rows, roomName, onRoom, onRow, onClose }: Props) {
  return (
    <div className="card-detail" data-testid="card-detail">
      <div className="conv-head">
        <div className="conv-room"><span>{CARD_TITLE[k]}</span></div>
        <button type="button" className="x" title="閉じる (Esc)" onClick={onClose}>✕</button>
        <div className="conv-meta">カードの詳細 (見るだけ)</div>
      </div>
      <div className="conv-body detail-body">
        <Body k={k} s={s} stale={stale} aiRuns={aiRuns} rows={rows} roomName={roomName} onRoom={onRoom} onRow={onRow} />
      </div>
    </div>
  );
}

function Body({ k, s, stale, aiRuns, rows, roomName, onRoom, onRow }: Omit<Props, 'summary' | 'onClose'> & { s: MonitorSummary }) {
  switch (k) {
    case 'health': {
      const beats = s.beats;
      return (
        <>
          {healthItems(s, stale).map((h) => (
            <div className="svc" key={h.label}><i className={`dot ${STATE_DOT[h.state]}`} /><span>{h.label}</span><span className="muted">{STATE_LABEL[h.state]}</span></div>
          ))}
          {beats && <>
            <div className="kv"><span>AI の鼓動 (最後)</span><b>{time(beats.ai)}</b></div>
            {'courier' in beats && <div className="kv"><span>配達役の鼓動 (最後)</span><b>{time(beats.courier)}</b></div>}
          </>}
        </>
      );
    }
    case 'watch': {
      const w = s.watchdogs;
      if (!w) return <div className="muted">最初の見回りの前です</div>;
      const items = [...w.items.filter(isWatchAbnormal), ...w.items.filter((x) => !isWatchAbnormal(x))];
      return (
        <>
          <div className="kv"><span>最後に見回った時刻</span><b>{time(w.at)}</b></div>
          {items.map((it) => (
            <div className="svc" key={it.id}><i className={`dot ${STATE_DOT[it.state] ?? 'warn'}`} /><span>{it.id}</span><span className="muted">{STATE_LABEL[it.state] ?? it.state}</span></div>
          ))}
        </>
      );
    }
    case 'courier': {
      const c = s.courier;
      if (!c) return <div className="muted">配達役の鼓動がありません</div>;
      const teams = [...c.teams.filter(isTeamAbnormal), ...c.teams.filter((x) => !isTeamAbnormal(x))];
      return (
        <>
          <div className="kv"><span>鼓動の時刻</span><b>{time(c.at)}</b></div>
          <div className="kv"><span>新着の合計</span><b>{c.pending}</b></div>
          {teams.map((t) => (
            <div className="svc" key={t.name}><i className={`dot ${teamState(t.state).dot}`} /><span>{t.name}</span><span className={isTeamAbnormal(t) ? 'warn-text' : 'muted'}>{teamState(t.state).label}{t.state !== teamState(t.state).label ? ` (${t.state})` : ''}{t.pending > 0 ? ` · 新着 ${t.pending}` : ''}</span></div>
          ))}
          {c.problem && <div className="muted warn-text">{c.problem}</div>}
        </>
      );
    }
    case 'rooms': {
      const rooms = s.posts?.rooms_today;
      if (!rooms) return <div className="muted">取れません</div>;
      if (rooms.length === 0) return <div className="muted">今日の投稿はまだありません</div>;
      const max = Math.max(1, ...rooms.map((r) => r.count));
      return (
        <>
          <div className="muted">押すと、左の流れをその部屋だけにします</div>
          {rooms.map((r) => (
            <button type="button" className="bar-row pick" key={r.room_id} onClick={() => onRoom(r.room_id)}>
              <span className="bar-label">{r.name || roomName(r.room_id)}</span>
              <span className="bar"><i style={{ width: `${(r.count / max) * 100}%`, background: roomColor(r.room_id) }} /></span>
              <b>{r.count}</b>
            </button>
          ))}
        </>
      );
    }
    case 'voice': {
      const v = s.voice;
      const g = voiceRowsByState(rows, new Date());
      const groups: Array<[keyof typeof g, string]> = [['working', '文字起こし中'], ['error', '失敗'], ['none', '文字起こしなし'], ['done', '済み']];
      return (
        <>
          {v ? <div className="kv"><span>今日の声 (見える部屋)</span><b>{v.today}</b></div> : <div className="muted">取れません</div>}
          <div className="muted">下は流れに読み込んである今日の声の行 (押すと会話)</div>
          {groups.map(([key, label]) => (
            <div key={key} className="detail-group">
              <div className="kv"><span>{label}</span><b>{v ? (v[key] ?? 0) : g[key].length}</b></div>
              {g[key].map((m) => (
                <button type="button" className="detail-row pick" key={m.id} onClick={() => onRow(m)}>
                  <span className="muted">{time(m.created_at).slice(-8, -3)}</span> {m.room_name ?? roomName(m.room_id)} · {m.sender_display_name ?? '—'} {displayText(m).slice(0, 40)}
                </button>
              ))}
            </div>
          ))}
        </>
      );
    }
    case 'ai': {
      const runs = [...aiRuns.values()].sort((a, b) => b.at - a.at);
      if (runs.length === 0) return <div className="muted">いま動いている AI はありません</div>;
      return (
        <>
          <div className="muted">押すと、左の流れをその部屋だけにします</div>
          {runs.map((r) => (
            <button type="button" className="detail-row pick" key={r.room_id} onClick={() => onRoom(r.room_id)}>
              <span className="st">{r.who}</span> {r.message} <span className="muted">· {roomName(r.room_id)}</span>
            </button>
          ))}
        </>
      );
    }
    case 'tasks':
      return <TaskList />;
    case 'week':
      return <PostsDetail week={s.posts?.week} month={s.posts?.month} />;
  }
}

/**
 * 今週の投稿の詳細 (12-17 19:05 小野さん)。今週・今月・3 か月・6 か月・1 年を切り替え、横幅いっぱいの棒グラフ + 表。
 * ★ 今週・今月は 30 秒ごとの summary の日ごとの数。3 か月・6 か月 (週ごと)・1 年 (月ごと) は選んだときだけ本体に聞く (19:18)
 * ★ 棒は 1 色 (数の大きさだけ)。今の日・期間だけ明るく。棒に乗せると上の札に期間と件数
 */
type PostsRange = 'week' | 'month' | LongRange;
const RANGE_TABS: Array<{ k: PostsRange; label: string }> = [
  { k: 'week', label: '今週' }, { k: 'month', label: '今月' }, { k: '3m', label: '3か月' }, { k: '6m', label: '6か月' }, { k: '1y', label: '1年' },
];
const isLong = (r: PostsRange): r is LongRange => r === '3m' || r === '6m' || r === '1y';
interface ViewBar { key: string; count: number; pct: number; now: boolean; readout: string; axis: string; weekend: boolean; row: string }

function PostsDetail({ week, month }: { week?: Array<{ date: string; count: number }>; month?: Array<{ date: string; count: number }> }) {
  const [chosen, setRange] = useState<PostsRange>('week');
  const [hover, setHover] = useState<number | null>(null);
  const [long, setLong] = useState<Partial<Record<LongRange, MonitorPosts | 'loading' | 'error'>>>({});
  const load = (r: LongRange) => {
    setLong((m) => ({ ...m, [r]: 'loading' }));
    api.getMonitorPosts(r).then(
      (v) => setLong((m) => ({ ...m, [r]: v })),
      () => setLong((m) => ({ ...m, [r]: 'error' })),
    );
  };
  // 今月を選んだ後に今月の無い答え (古い本体) が来たら、表示も札も今週に揃える
  const range: PostsRange = chosen === 'month' && !month ? 'week' : chosen;
  const pick = (r: PostsRange) => { setRange(r); setHover(null); if (isLong(r)) load(r); };

  let view: { bars: ViewBar[]; total: number; avg: number; max: number; per: string } | null = null;
  let note: ReactNode = null;
  if (isLong(range)) {
    const got = long[range];
    if (got === 'error') note = <div className="muted">取れません <button type="button" className="chip" onClick={() => load(range)}>もう一度</button></div>;
    else if (!got || got === 'loading') note = <div className="muted">読み込み中…</div>;
    else {
      const c = periodChart(got.bars, got.unit);
      view = { ...c, bars: c.bars.map((b) => ({ key: b.start, count: b.count, pct: b.pct, now: b.current, readout: `${b.text}${b.current ? (got.unit === 'week' ? ' 今週' : ' 今月') : ''}`, axis: b.label ? b.short : '', weekend: false, row: b.text })) };
    }
  } else {
    const days = range === 'month' ? month : week;
    if (!days) return <div className="muted">取れません</div>;
    const c = postsChart(days);
    view = { ...c, per: '1 日平均', bars: c.bars.map((b) => ({ key: b.date, count: b.count, pct: b.pct, now: b.today, readout: `${b.md} (${b.dow})${b.today ? ' 今日' : ''}`, axis: b.label ? (days.length <= 7 ? `${b.md} ${b.dow}` : b.md) : '', weekend: b.weekend, row: `${b.date} (${b.dow})${b.today ? ' 今日' : ''}` })) };
  }
  const tabLabel = RANGE_TABS.find((t) => t.k === range)!.label;
  const unitWord = range === '1y' ? '月' : isLong(range) ? '週' : '日';
  const shown = view?.bars[hover ?? view.bars.length - 1];
  const cols = view ? { gridTemplateColumns: `repeat(${view.bars.length}, minmax(0,1fr))` } : undefined;
  return (
    <>
      <div className="posts-tabs">
        {RANGE_TABS.map((t) => (
          <button key={t.k} type="button" className={`chip${range === t.k ? ' on' : ''}`} aria-pressed={range === t.k}
            disabled={t.k === 'month' && !month} title={t.k === 'month' && !month ? '本体が古いので今月はまだ出せません' : undefined}
            onClick={() => pick(t.k)}>{t.label}</button>
        ))}
        {view && <span className="muted posts-sum">合計 {view.total} 件 · {view.per} {view.avg}</span>}
      </div>
      {note}
      {view && (
        <>
          <div className="posts-readout" data-testid="posts-readout" aria-live="polite">
            {shown ? <>{shown.readout} <b>{shown.count} 件</b></> : '—'}
          </div>
          <div className="posts-chart" role="img" aria-label={`${tabLabel}の${unitWord}ごとの投稿数。最大 ${view.max} 件`}>
            <div className="posts-max muted">{view.max}</div>
            <div className="posts-bars" style={cols} onMouseLeave={() => setHover(null)}>
              {view.bars.map((b, i) => (
                <div key={b.key} data-testid="posts-bar" className={`pb${b.now ? ' today' : ''}${hover === i ? ' hov' : ''}`}
                  onMouseEnter={() => setHover(i)} title={`${b.readout} ${b.count} 件`}>
                  <i style={{ height: `${b.count ? Math.max(b.pct, 2) : 0}%` }} />
                </div>
              ))}
            </div>
            <div className="posts-axis" style={cols}>
              {view.bars.map((b) => <span key={b.key} className={b.weekend ? 'we' : undefined}>{b.axis}</span>)}
            </div>
          </div>
          <table className="posts-table">
            <caption className="muted">{tabLabel}の{unitWord}ごとの投稿 (新しい順)</caption>
            <thead><tr><th scope="col">{unitWord === '日' ? '日付' : '期間'}</th><th scope="col">件数</th></tr></thead>
            <tbody>
              {[...view.bars].reverse().map((b) => <tr key={b.key}><td>{b.row}</td><td>{b.count}</td></tr>)}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

/** 自分の残りのタスク (チャットと同じ /api/tasks。持ち主が自分のものだけ)。開くたびに読み直す */
function TaskList() {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let alive = true;
    api.listTasks({ status: 'open' })
      .then((r) => { if (alive) setTasks(tasksByDue(r.tasks)); })
      .catch(() => { if (alive) setErr(true); });
    return () => { alive = false; };
  }, []);
  if (err) return <div className="muted">取れません</div>;
  if (!tasks) return <div className="muted">読み込み中…</div>;
  if (tasks.length === 0) return <div className="muted">残りのタスクはありません</div>;
  return (
    <>
      {tasksByRoom(tasks).map((g) => (
        <div className="task-group" key={g.key || "none"}>
          <h4 className="task-room">{g.room} <span className="muted">{g.tasks.length}</span></h4>
          {g.tasks.map((t) => (
            <div className="kv" key={t.id}><span>{t.title}</span><b className="muted">{t.due_date ?? '期限なし'}</b></div>
          ))}
        </div>
      ))}
    </>
  );
}
