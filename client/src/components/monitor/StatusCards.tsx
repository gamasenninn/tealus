/**
 * docs/19 §4.4 ② 様子のカードの段 (見た目は案 v3 の上の 1 段)。
 * ★ 置くのは本体が返したカードだけ。列はカードの数で割る (空のカードを置かない)
 * ★ グラフは div の棒 (ライブラリを足さない・canvas を増やさない)
 */
import { memo, useEffect, useState } from 'react';
import { roomColor } from './monitorLogic';
import { CARD_TITLE } from './CardDetail';
import {
  healthItems, visibleCards, abnormalFirst, isWatchAbnormal, isTeamAbnormal, teamState, topRooms, CARD_ROWS_MAX, SUMMARY_POLL_MS, SUMMARY_STALE_MS,
  type AgentRun, type CardKey, type MonitorSummary,
} from './cardsLogic';

/**
 * 30 秒ごとに取り直す。失敗したら前の値のまま (壁の画面を空にしない)。外したら止める。
 * ★ 監査 5: 最後に取れてから 90 秒を超えたら stale (本体を「不明」にし、カードを薄くする)。止まった本体の古い数を「今」と見せない
 */
export function useMonitorSummary(fetcher: () => Promise<MonitorSummary>): { summary: MonitorSummary | null; stale: boolean } {
  const [summary, setSummary] = useState<MonitorSummary | null>(null);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let alive = true;
    let lastOk = Date.now();
    const load = () => {
      fetcher().then((s) => { if (!alive) return; lastOk = Date.now(); setSummary(s); setStale(false); })
        .catch(() => { if (alive && Date.now() - lastOk > SUMMARY_STALE_MS) setStale(true); });
    };
    load();
    const t = setInterval(load, SUMMARY_POLL_MS);
    // 取り直しの合間にも見る (30 秒ごとだけだと最大 30 秒遅れる)
    const check = setInterval(() => { if (alive && Date.now() - lastOk > SUMMARY_STALE_MS) setStale(true); }, 10_000);
    return () => { alive = false; clearInterval(t); clearInterval(check); };
  }, [fetcher]);
  return { summary, stale };
}

const STATE_DOT: Record<string, string> = { ok: 'ok', bad: 'bad', unknown: 'warn', down: 'bad', error: 'bad', warn: 'warn', skip: 'off' };
const STATE_LABEL: Record<string, string> = { ok: '○', bad: '×', unknown: '不明', down: '止まっている', error: '読めない', skip: '休み' };
const NA = <div className="muted">取れません</div>;
const hhmm = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 5); };

interface Props {
  summary: MonitorSummary | null;
  /** 最後に取れてから久しい (監査 5) */
  stale?: boolean;
  aiRuns: ReadonlyMap<string, AgentRun>;
  roomName: (roomId: string) => string;
  /** §4.5 カードを押すと詳細 (渡さなければ押せない) */
  onOpen?: (k: CardKey) => void;
  /** 詳細を開いているカード */
  active?: CardKey | null;
}

export const StatusCards = memo(function StatusCards({ summary, stale = false, aiRuns, roomName, onOpen, active = null }: Props) {
  const keys = visibleCards(summary);
  if (!summary || keys.length === 0) return null;
  return (
    <section className={`panels${stale ? ' stale' : ''}`} style={{ gridTemplateColumns: `repeat(${keys.length}, minmax(0, 1fr))` }} title={stale ? '本体から取れていません (古い数です)' : undefined}>
      {keys.map((k) => (onOpen
        ? (
          <div key={k} className={`card-click${active === k ? ' on' : ''}`} role="button" tabIndex={0} aria-label={`${CARD_TITLE[k]}の詳細`} aria-pressed={active === k}
            onClick={() => onOpen(k)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(k); } }}>
            <Card k={k} s={summary} stale={stale} aiRuns={aiRuns} roomName={roomName} />
          </div>
        )
        : <Card key={k} k={k} s={summary} stale={stale} aiRuns={aiRuns} roomName={roomName} />))}
    </section>
  );
});

/** 入りきらない分の 1 行 */
const More = ({ rest, restAbnormal }: { rest: number; restAbnormal: number }) => (rest > 0
  ? <div className={`muted${restAbnormal > 0 ? ' warn-text' : ''}`}>ほか {rest} 件{restAbnormal > 0 ? ` (異常 ${restAbnormal})` : ''}</div>
  : null);

function Card({ k, s, stale, aiRuns, roomName }: { k: CardKey; s: MonitorSummary; stale: boolean; aiRuns: ReadonlyMap<string, AgentRun>; roomName: (id: string) => string }) {
  switch (k) {
    case 'health':
      return (
        <div className="card">
          <h3>動いているもの</h3>
          {healthItems(s, stale).map((h) => (
            <div className="svc" key={h.label}><i className={`dot ${STATE_DOT[h.state]}`} /><span>{h.label}</span><span className="muted">{STATE_LABEL[h.state]}</span></div>
          ))}
        </div>
      );
    case 'watch': {
      const w = s.watchdogs;
      const o = w ? abnormalFirst(w.items, isWatchAbnormal, CARD_ROWS_MAX) : null;
      return (
        <div className="card">
          <h3>見張り <span className={`muted${o && o.abnormal > 0 ? ' bad-text' : ''}`}>{o && o.abnormal > 0 ? `異常 ${o.abnormal}` : w ? hhmm(w.at) : 'まだ'}</span></h3>
          {!w || !o || w.items.length === 0
            ? <div className="muted">{w ? '見ているものはありません' : '最初の見回りの前です'}</div>
            : <>
              {o.shown.map((it) => (
                <div className="svc" key={it.id}><i className={`dot ${STATE_DOT[it.state] ?? 'warn'}`} /><span>{it.id}</span><span className="muted">{STATE_LABEL[it.state] ?? it.state}</span></div>
              ))}
              <More rest={o.rest} restAbnormal={o.restAbnormal} />
            </>}
        </div>
      );
    }
    case 'ai': {
      const runs = [...aiRuns.values()].sort((a, b) => b.at - a.at).slice(0, 4);
      return (
        <div className="card">
          <h3>AI が今やっていること <span className="muted">{runs.length} 件</span></h3>
          {runs.length === 0
            ? <div className="muted">いま動いている AI はありません</div>
            : runs.map((r) => (
              <div className="ai-run" key={r.room_id}><span className="st">{r.who}</span> {r.message} <span className="muted">· {roomName(r.room_id)}</span></div>
            ))}
        </div>
      );
    }
    case 'rooms': {
      const p = s.posts;
      const all = p?.rooms_today;
      const top = all ? topRooms(all) : null;   // ★ §4.5 本体は全部を返す。カードは上位、詳細で全部
      const rooms = top?.shown;
      const max = Math.max(1, ...(rooms ?? []).map((r) => r.count));
      return (
        <div className="card">
          <h3>今日の部屋 <span className="muted">{p ? `${p.today} 件` : ''}</span></h3>
          {!rooms ? NA
            : rooms.length === 0
              ? <div className="muted">今日の投稿はまだありません</div>
              : rooms.map((r) => (
                <div className="bar-row" key={r.room_id}>
                  <span className="bar-label">{r.name || roomName(r.room_id)}</span>
                  <span className="bar"><i style={{ width: `${(r.count / max) * 100}%`, background: roomColor(r.room_id) }} /></span>
                  <b>{r.count}</b>
                </div>
              ))}
          {top && top.rest > 0 && <div className="muted">ほか {top.rest} 部屋 ({top.restCount} 件)</div>}
        </div>
      );
    }
    case 'voice': {
      const v = s.voice;
      return (
        <div className="card">
          <h3>声 <span className="muted">今日</span></h3>
          {!v ? NA : <>
            <div className="kv"><span>声の投稿</span><b>{v.today}</b></div>
            <div className="kv"><span>文字起こし済み</span><b>{v.done}</b></div>
            <div className="kv"><span>文字起こし中</span><b>{v.working}</b></div>
            {v.error > 0 && <div className="kv"><span>失敗</span><b className="bad-text">{v.error}</b></div>}
            {(v.none ?? 0) > 0 && <div className="kv"><span>文字起こしなし</span><b>{v.none}</b></div>}
          </>}
        </div>
      );
    }
    case 'courier': {
      const c = s.courier;
      const o = c ? abnormalFirst(c.teams, isTeamAbnormal, CARD_ROWS_MAX) : null;
      return (
        <div className="card">
          <h3>班の便 <span className="muted">{c ? `新着 ${c.pending}` : '鼓動なし'}</span>{o && o.abnormal > 0 && <span className="warn-text"> 異常 {o.abnormal}</span>}</h3>
          {o?.shown.map((t) => (
            <div className="svc" key={t.name}><i className={`dot ${teamState(t.state).dot}`} /><span>{t.name}</span><span className={isTeamAbnormal(t) ? 'warn-text' : 'muted'}>{teamState(t.state).label}{t.pending > 0 ? ` · 新着 ${t.pending}` : ''}</span></div>
          ))}
          {o && <More rest={o.rest} restAbnormal={o.restAbnormal} />}
          {c?.problem && <div className="muted warn-text" title={c.problem}>知らせあり</div>}
        </div>
      );
    }
    case 'tasks': {
      const t = s.tasks;
      return (
        <div className="card">
          <h3>タスク <span className="muted">自分の分</span></h3>
          {!t ? NA : <>
            <div className="kv"><span>残り</span><b>{t.open}</b></div>
            <div className="kv"><span>期限が今日まで</span><b className={t.due > 0 ? 'warn-text' : ''}>{t.due}</b></div>
          </>}
        </div>
      );
    }
    case 'week': {
      const week = s.posts?.week;
      const max = Math.max(1, ...(week ?? []).map((d) => d.count));
      return (
        <div className="card">
          <h3>今週の投稿 <span className="muted">日ごと</span></h3>
          {!week ? NA : (
            <div className="week">
              {week.map((d, i) => (
                <div className={`wk${i === week.length - 1 ? ' today' : ''}`} key={d.date} title={`${d.date} ${d.count} 件`}>
                  <i style={{ height: `${Math.max(4, (d.count / max) * 100)}%` }} />
                  <span>{d.date.slice(8)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }
  }
}
