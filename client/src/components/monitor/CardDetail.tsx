/**
 * docs/19 §4.5 カードの詳細 — カードを押すと右上 (会話の窓と同じ場所) に出る。
 * ★ 読むだけ (§9)。書く・済みにする道具は置かない
 * ★ 見える範囲は増やさない: カードと同じ summary (その人の範囲・管理者だけの項は管理者だけ) と、タスクはチャットと同じ自分の分
 * ★ 中身は開くたびに作り直す (ためない)
 */
import { useEffect, useState } from 'react';
import { api } from '../../services/api';
import type { Task } from '../../types';
import { roomColor, displayText, type MonitorMessage } from './monitorLogic';
import {
  healthItems, isWatchAbnormal, isTeamAbnormal, voiceRowsByState, tasksByDue, tasksByRoom, teamState, postsChart,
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
 * 今週の投稿の詳細 (12-17 19:05 小野さん)。今週・今月を切り替え、横幅いっぱいの日ごとの棒グラフ + 表。
 * ★ 棒は 1 色 (数の大きさだけ)。今日だけ明るく。数は文字の色で、棒に乗せると上の札に日付と件数
 */
function PostsDetail({ week, month }: { week?: Array<{ date: string; count: number }>; month?: Array<{ date: string; count: number }> }) {
  const [chosen, setRange] = useState<'week' | 'month'>('week');
  const [hover, setHover] = useState<number | null>(null);
  // 今月を選んだ後に今月の無い答え (古い本体) が来たら、表示も札も今週に揃える
  const range = chosen === 'month' && month ? 'month' : 'week';
  const days = range === 'month' ? month : week;
  if (!days) return <div className="muted">取れません</div>;
  const c = postsChart(days);
  const pick = (r: 'week' | 'month') => { setRange(r); setHover(null); };
  const shown = c.bars[hover ?? c.bars.length - 1];
  return (
    <>
      <div className="posts-tabs">
        <button type="button" className={`chip${range === 'week' ? ' on' : ''}`} aria-pressed={range === 'week'} onClick={() => pick('week')}>今週</button>
        <button type="button" className={`chip${range === 'month' ? ' on' : ''}`} aria-pressed={range === 'month'} disabled={!month} title={month ? undefined : '本体が古いので今月はまだ出せません'} onClick={() => pick('month')}>今月</button>
        <span className="muted posts-sum">合計 {c.total} 件 · 1 日平均 {c.avg}</span>
      </div>
      <div className="posts-readout" data-testid="posts-readout" aria-live="polite">
        {shown ? <>{shown.md} ({shown.dow}){shown.today ? ' 今日' : ''} <b>{shown.count} 件</b></> : '—'}
      </div>
      <div className="posts-chart" role="img" aria-label={`${range === 'week' ? '今週' : '今月'}の日ごとの投稿数。最大 ${c.max} 件`}>
        <div className="posts-max muted">{c.max}</div>
        <div className="posts-bars" style={{ gridTemplateColumns: `repeat(${c.bars.length}, minmax(0,1fr))` }} onMouseLeave={() => setHover(null)}>
          {c.bars.map((b, i) => (
            <div key={b.date} data-testid="posts-bar" className={`pb${b.today ? ' today' : ''}${hover === i ? ' hov' : ''}`}
              onMouseEnter={() => setHover(i)} title={`${b.md} (${b.dow}) ${b.count} 件`}>
              <i style={{ height: `${b.count ? Math.max(b.pct, 2) : 0}%` }} />
            </div>
          ))}
        </div>
        <div className="posts-axis" style={{ gridTemplateColumns: `repeat(${c.bars.length}, minmax(0,1fr))` }}>
          {c.bars.map((b) => <span key={b.date} className={b.weekend ? 'we' : undefined}>{b.label ? (days.length <= 7 ? `${b.md} ${b.dow}` : b.md) : ''}</span>)}
        </div>
      </div>
      <table className="posts-table">
        <caption className="muted">{range === 'week' ? '今週' : '今月'}の日ごとの投稿 (新しい順)</caption>
        <thead><tr><th scope="col">日付</th><th scope="col">件数</th></tr></thead>
        <tbody>
          {[...c.bars].reverse().map((b) => (
            <tr key={b.date}><td>{b.date} ({b.dow}){b.today ? ' 今日' : ''}</td><td>{b.count}</td></tr>
          ))}
        </tbody>
      </table>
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
