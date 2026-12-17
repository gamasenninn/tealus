/**
 * docs/19 モニター画面 `/monitor` (作る順 ① + 図)。全部の部屋の投稿が 1 行ずつ流れ、行を選ぶと会話の窓、右下に言葉のつながりの図。
 * ★ 見せる範囲は本体が決める (/api/monitor/*・モニターの socket、§4)。この画面は受け取ったものを並べるだけ。
 * ★ モニターからは書かない (§9)。既読も付けない (チャットの読み込みの口を使わない)。
 * ★ ログイン必須の枠 (PrivateRoute) の外に置く (§5.2.1)。札 (§5) は後の段。今はふつうのログインの鍵だけ
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { disconnectSocket } from '../../services/socket';
import type { Socket } from 'socket.io-client';
import { useAuthStore } from '../../stores/authStore';
import { api } from '../../services/api';
import { connectMonitorSocket } from '../../services/monitorSocket';
import type { Transcription } from '../../types';
import {
  CONTEXT_AFTER, CONTEXT_BEFORE, IDLE_CLOSE_MS, applyUpdate, buildTermMatcher, countRecent, countToday, createIdleTimer, displayText,
  isTranscribing, matchesFilter, matchesRoom, mergeRows, messageKind, reconcileRows, removeRow, roomColor, splitByTerms, upsertRow,
  type Filter, type MonitorLink, type MonitorMessage, type MonitorRoom, type MonitorTerm, type RowKind, type TermMatcher,
} from './monitorLogic';
import { createWordGraph, kindStyle, KIND_STYLE, type WordGraph } from './wordGraph';
import { createFluid, type Fluid } from './fluid';
import { StatusCards, useMonitorSummary } from './StatusCards';
import { applyAgentStatus, pruneAgentRuns, type AgentRun, type CardKey, type MonitorSummary } from './cardsLogic';
import { CardDetail } from './CardDetail';
import { Splitter } from './Splitter';
import { loadRatio, saveRatio, splitTemplate, SPLIT_COL, SPLIT_ROW } from './splitLogic';
import './monitor.css';

const FILTERS: Array<{ k: Filter; label: string }> = [
  { k: 'all', label: 'すべて' }, { k: 'voice', label: '声' }, { k: 'ai', label: 'AI' }, { k: 'cc', label: '班 (@cc-)' }, { k: 'task', label: 'タスク' },
];
const TAG_LABEL: Partial<Record<RowKind, string>> = { voice: '声', ai: 'AI', img: '写真', task: 'タスク', cc: '班' };
const RECENT_LIMIT = 80;

const hhmm = (iso: string) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const prefersReducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** 大きい画面 (4K を等倍で映す壁) では全体を大きくする (案 v5 の setU) */
function scaleFor(w: number, h: number) {
  return Math.round(Math.max(1, Math.min(3, Math.min(w / 1920, h / 1080))) * 20) / 20;
}

function Rich({ text, matcher, kindOf, onTerm, hitTerm }: { text: string; matcher: TermMatcher; kindOf: ReadonlyMap<string, string>; onTerm?: (id: string) => void; hitTerm?: string | null }): ReactNode {
  return splitByTerms(text, matcher).map((s, k) => {
    if (s.kind === 'text') return <span key={k}>{s.text}</span>;
    if (s.kind === 'mention') return <span key={k} className="mention">{s.text}</span>;
    const term = s.termId;
    return (
      <span key={k} className={`tm${hitTerm === term ? ' hit' : ''}`} style={{ ['--kc' as string]: kindStyle(kindOf.get(term) ?? '').c }}
        onClick={onTerm ? (e) => { e.stopPropagation(); onTerm(term); } : undefined}>{s.text}</span>
    );
  });
}

/**
 * ★ 監査 (9): 毎秒・毎 250 ms 変わるもの (時計・数・残り秒の輪) は小さな部品に閉じ込める。
 *   ページ全体を描き直すと、200 行ぶんの言葉探しが毎秒やり直しになる (壁の弱い機械で 24 時間)
 */
function useTick(ms: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

/** ★ ② 本体の数 (その人の範囲の部屋で数えたもの、30 秒ごと) があればそれを出す。無い間は受け取った分で数える */
function Pulse({ rows, summary, stale }: { rows: readonly MonitorMessage[]; summary: MonitorSummary | null; stale: boolean }) {
  const now = useTick(1000);
  if (summary?.posts && !stale) {
    return (
      <div className="pulse" title="見えている部屋で数えています (30 秒ごと)">
        <span>今日の投稿<b>{summary.posts.today}</b></span>
        <span>直近 10 分<b>{summary.posts.last10min}</b></span>
      </div>
    );
  }
  return (
    <div className="pulse" title="この画面が受け取った分で数えています (最大 200 行)">
      <span>今日の投稿<b>{countToday(rows, now)}</b></span>
      <span>直近 10 分<b>{countRecent(rows, now, 10 * 60_000)}</b></span>
    </div>
  );
}

const fetchSummary = () => api.getMonitorSummary();

function Clock() {
  const now = useTick(1000);
  return <div className="clock">{now.toTimeString().slice(0, 8)}</div>;
}

function IdleRing({ remainingMs }: { remainingMs: () => number }) {
  useTick(250);
  const left = remainingMs();
  return (
    <span className="back">
      <svg className="timer" viewBox="0 0 22 22"><circle cx="11" cy="11" r="9" style={{ strokeDashoffset: 57 * (1 - left / IDLE_CLOSE_MS) }} /></svg>
      <span>{Math.max(0, Math.ceil(left / 1000))} 秒で流れに戻ります</span>
    </span>
  );
}

interface RowProps {
  r: MonitorMessage; kind: RowKind; cls: string; roomName: string;
  matcher: TermMatcher; termKind: ReadonlyMap<string, string>; termFilter: string | null;
  onPick: (r: MonitorMessage) => void;
}
/** ★ 監査 (9): 流れの 1 行。中身が変わらなければ描き直さない */
const Row = memo(function Row({ r, kind, cls, roomName, matcher, termKind, termFilter, onPick }: RowProps) {
  const color = roomColor(r.room_id);
  const tag = TAG_LABEL[kind];
  return (
    <div data-id={r.id} className={cls} style={{ ['--glow' as string]: `${color}55` }} onClick={() => onPick(r)}>
      <span className="t">{hhmm(r.created_at)}</span>
      <span className="room" style={{ borderColor: color }}>{roomName}</span>
      <span className="who">{r.sender_display_name ?? '—'}</span>
      <span className="body">
        {tag && <span className={`tag ${kind}`}>{tag}</span>}
        {isTranscribing(r) && !displayText(r)
          ? <span className="pending">文字起こし中</span>
          : <Rich text={displayText(r)} matcher={matcher} kindOf={termKind} hitTerm={termFilter} />}
      </span>
    </div>
  );
});

export default function MonitorPage() {
  const { user, isLoading } = useAuthStore();
  const [rows, setRows] = useState<MonitorMessage[]>([]);
  const [rooms, setRooms] = useState<MonitorRoom[]>([]);
  const [terms, setTerms] = useState<{ terms: MonitorTerm[]; links: MonitorLink[] }>({ terms: [], links: [] });
  const [botIds, setBotIds] = useState<ReadonlySet<string>>(new Set());
  const [aiRuns, setAiRuns] = useState<ReadonlyMap<string, AgentRun>>(new Map());   // ② AI が今やっていること (部屋ごとに 1 つ)
  const { summary, stale: summaryStale } = useMonitorSummary(fetchSummary);
  const [conn, setConn] = useState<'connecting' | 'ok' | 'reconnecting'>('connecting');
  const [filter, setFilter] = useState<Filter>('all');
  const [termFilter, setTermFilter] = useState<string | null>(null);
  const [roomFilter, setRoomFilter] = useState<string | null>(null);   // §4.5 カードの詳細から部屋で絞る
  const [detail, setDetail] = useState<CardKey | null>(null);   // §4.5 開いているカードの詳細 (会話の窓とは同時に開かない)
  const detailRef = useRef<CardKey | null>(null);
  detailRef.current = detail;
  const [selId, setSelId] = useState<string | null>(null);
  const [ctx, setCtx] = useState<{ room: { id: string; name: string }; focus_id: string; messages: MonitorMessage[] } | null>(null);
  const [ctxError, setCtxError] = useState<string | null>(null);
  const [hovering, setHovering] = useState(false);
  const [pending, setPending] = useState<MonitorMessage[]>([]);
  // ★ 監査 (10): 日付が変わったら図の「今日話に出た」を数え直す (図を作り直す)
  const [day, setDay] = useState(() => new Date().toDateString());
  const [hotCount, setHotCount] = useState(0);
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(new Set());
  const [scale, setScale] = useState(() => scaleFor(window.innerWidth, window.innerHeight));
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  // ★ 監査 (2): 今選んでいる行 (会話の答えを入れてよいか) と、その部屋 (取り直しで外れたら閉じる)
  const selIdRef = useRef<string | null>(null);
  const selRoomRef = useRef<string | undefined>(undefined);
  // ★ 監査 (8): マウスが流れの上に置かれたまま 60 秒動かなければ、止めるのをやめる (壁の機械でカーソルが残ったまま止まり続けない)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverOn = useCallback(() => {
    setHovering(true);
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHovering(false), IDLE_CLOSE_MS);
  }, []);
  const hoverOff = useCallback(() => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    setHovering(false);
  }, []);
  useEffect(() => () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); }, []);

  const paused = hovering || selId !== null;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const roomIdsRef = useRef<ReadonlySet<string>>(new Set());
  roomIdsRef.current = useMemo(() => new Set(rooms.map((r) => r.id)), [rooms]);
  const roomNameOf = useCallback((id: string) => rooms.find((x) => x.id === id)?.name ?? '—', [rooms]);
  // ② AI の表示: 部屋が範囲から外れたら消す・1 分ごとに古いもの (idle が届かなかった) を捨てる
  useEffect(() => { setAiRuns((m) => { const ids = roomIdsRef.current; const n = new Map([...m].filter(([k]) => ids.has(k))); return n.size === m.size ? m : n; }); }, [rooms]);
  // ★ 監査 1: 絞っている部屋が範囲から外れたら絞り込みも外す (一覧の取り直しのどの道から来ても)
  useEffect(() => { setRoomFilter((f) => (f && !roomIdsRef.current.has(f) ? null : f)); }, [rooms]);
  useEffect(() => { const t = setInterval(() => setAiRuns((m) => pruneAgentRuns(m, Date.now())), 60_000); return () => clearInterval(t); }, []);

  const matcher = useMemo(() => buildTermMatcher(terms.terms), [terms]);
  const matcherRef = useRef(matcher);
  matcherRef.current = matcher;
  const termKind = useMemo(() => new Map(terms.terms.map((t) => [t.id, t.kind])), [terms]);
  const hasGraph = terms.terms.length > 0;

  const graphRef = useRef<WordGraph | null>(null);
  const fluidRef = useRef<Fluid | null>(null);
  const fluidCanvas = useRef<HTMLCanvasElement>(null);
  const gwrap = useRef<HTMLDivElement>(null);
  const gcanvas = useRef<HTMLCanvasElement>(null);
  const gpanel = useRef<HTMLDivElement>(null);
  const greset = useRef<HTMLButtonElement>(null);
  // ---- 境界 (12-17 小野さん「VS Code のようにスライド」、docs/19 §3)。割合は機械ごとに localStorage へ ----
  const mainEl = useRef<HTMLElement>(null);
  const sideEl = useRef<HTMLDivElement>(null);
  const [colRatio, setColRatioState] = useState<number | null>(() => loadRatio(SPLIT_COL.key, SPLIT_COL.min, SPLIT_COL.max));
  const [rowRatio, setRowRatioState] = useState<number | null>(() => loadRatio(SPLIT_ROW.key, SPLIT_ROW.min, SPLIT_ROW.max));
  // ★ 見直し 4: 動いている間は画面の割合だけ。しまうのは離したとき (Splitter の onCommit)
  const setColRatio = useCallback((r: number | null) => { setColRatioState(r); }, []);
  const setRowRatio = useCallback((r: number | null) => { setRowRatioState(r); }, []);
  const commitColRatio = useCallback((r: number | null) => { saveRatio(SPLIT_COL.key, r); }, []);
  const commitRowRatio = useCallback((r: number | null) => { saveRatio(SPLIT_ROW.key, r); }, []);
  const rowsEl = useRef<HTMLDivElement>(null);
  const cvBody = useRef<HTMLDivElement>(null);

  // 行ごとに出た言葉 (図の光と、言葉での絞り込みに使う)
  const termsOf = useCallback((m: MonitorMessage) => matcher.find(displayText(m)), [matcher]);
  const rowTerms = useMemo(() => new Map(rows.map((r) => [r.id, termsOf(r)])), [rows, termsOf]);
  const visible = useMemo(() => rows.filter((r) => matchesFilter(messageKind(r, botIds), filter) && matchesRoom(r, roomFilter) && (termFilter === null || (rowTerms.get(r.id) ?? []).includes(termFilter))), [rows, botIds, filter, roomFilter, termFilter, rowTerms]);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  // ★ docs/19 §4.3 チャットの socket は持たない (ログイン画面から来たときは張られている。管理者のは全部屋に入っている)。
  //   部屋へ移るときは画面を読み直すので (「この部屋を開く」は <a>)、チャット側はそこで張り直す
  useEffect(() => { disconnectSocket(); }, []);

  // ---- 日付・大きさ ----
  useEffect(() => {
    const t = setInterval(() => { const d = new Date().toDateString(); setDay((cur) => (cur === d ? cur : d)); }, 60_000);
    const onResize = () => setScale(scaleFor(window.innerWidth, window.innerHeight));
    window.addEventListener('resize', onResize);
    return () => { clearInterval(t); window.removeEventListener('resize', onResize); };
  }, []);

  // ---- 背景 ----
  useEffect(() => {
    if (!fluidCanvas.current) return;
    const f = createFluid(fluidCanvas.current, prefersReducedMotion());
    fluidRef.current = f;
    return () => { f.destroy(); fluidRef.current = null; };
  }, [user]);

  // ---- 届いた投稿 1 件 ----
  const arrive = useCallback((m: MonitorMessage) => {
    // ★ 本体が範囲で絞っている (§4.3)。一覧を読めている間は、一覧に無い部屋の投稿を念のため捨てる
    if (roomIdsRef.current.size && !roomIdsRef.current.has(m.room_id)) return;
    if (pausedRef.current) setPending((p) => upsertRow(p, m));
    else {
      setRows((r) => upsertRow(r, m));
      setFreshIds((s) => new Set(s).add(m.id));
      setTimeout(() => setFreshIds((s) => { const n = new Set(s); n.delete(m.id); return n; }), 2700);
    }
    fluidRef.current?.add(roomColor(m.room_id), true);
    // ★ 新しい投稿に出た言葉が図で光る
    matcherRef.current.find(displayText(m)).forEach((t, k) => setTimeout(() => graphRef.current?.ignite(t), k * 260));
  }, []);

  // ---- 読み込み + socket ----
  useEffect(() => {
    if (!user) return;
    let alive = true;
    // ★ 監査 (3)(7): 取り直したら、今見せてよい部屋と取り直した範囲で、行・溜めた分・会話の窓をふるう
    const loadRecent = async () => {
      const [r, rec] = await Promise.all([api.getMonitorRooms(), api.getMonitorRecent(RECENT_LIMIT)]);
      if (!alive) return;
      const ids = new Set(r.rooms.map((x) => x.id));
      roomIdsRef.current = ids;
      setRooms(r.rooms);
      setRows((cur) => reconcileRows(cur, rec.messages as MonitorMessage[], ids, RECENT_LIMIT));
      setPending((p) => p.filter((x) => ids.has(x.room_id)));
      if (selRoomRef.current && !ids.has(selRoomRef.current)) closeConvRef.current();
      setRoomFilter((f) => (f && !ids.has(f) ? null : f));
    };
    void loadRecent().catch((e) => console.warn('[monitor] 最新の行を読めませんでした', e));
    // ★ 監査 (10): 辞書は 1 時間ごとに読み直す (開きっぱなしの画面にも辞書の変更が届く)。中身が同じなら図を作り直さない
    let termsKey = '';
    const loadTerms = () => api.getMonitorTerms()
      .then((t) => {
        const next = { terms: t.terms ?? [], links: t.links ?? [] };
        const key = JSON.stringify(next);
        if (alive && key !== termsKey) { termsKey = key; setTerms(next); }
      })
      .catch(() => { /* 辞書が無い採用者は図を出さない (§3.1) */ });
    void loadTerms();
    const termsTimer = setInterval(() => { void loadTerms(); }, 60 * 60_000);

    const s: Socket = connectMonitorSocket();
    let wasDown = false;
    s.on('connect', () => {
      setConn('ok');
      // ★ つなぎ直したら抜けた分を取り直す (§7)
      if (wasDown) void loadRecent().catch(() => {});
      wasDown = false;
    });
    s.on('disconnect', () => { wasDown = true; setConn('reconnecting'); });
    s.on('connect_error', () => { wasDown = true; setConn('reconnecting'); });
    s.on('message:new', (m: MonitorMessage) => arrive(m));
    const patch = (id: string, fn: (r: MonitorMessage) => MonitorMessage) => {
      setRows((r) => applyUpdate(r, id, fn));
      setPending((r) => applyUpdate(r, id, fn));
      setCtx((c) => (c ? { ...c, messages: applyUpdate(c.messages, id, fn) } : c));
    };
    s.on('message:updated', (d: { message_id: string; content: string | null; is_edited?: boolean }) => patch(d.message_id, (r) => ({ ...r, content: d.content, is_edited: d.is_edited })));
    s.on('message:deleted', (d: { message_id: string }) => {
      setRows((r) => removeRow(r, d.message_id));
      setPending((r) => removeRow(r, d.message_id));
      setCtx((c) => (c ? { ...c, messages: removeRow(c.messages, d.message_id) } : c));
    });
    const tx = (id: string, t: Partial<Transcription>) => patch(id, (r) => ({ ...r, transcription: { status: 'pending', ...r.transcription, ...t } as Transcription }));
    s.on('voice:status', (d: { message_id: string; status: Transcription['status'] }) => tx(d.message_id, { status: d.status }));
    s.on('voice:transcription', (d: { message_id: string; status: Transcription['status']; raw_text?: string | null; formatted_text?: string | null }) => {
      tx(d.message_id, { status: d.status, raw_text: d.raw_text, formatted_text: d.formatted_text });
      const text = d.formatted_text || d.raw_text;
      if (text) matcherRef.current.find(text).forEach((t, k) => setTimeout(() => graphRef.current?.ignite(t), k * 260));
    });
    // AI の口座を覚える (行の「AI」の印。本体が sender_is_bot を付けていればそちらが先)
    s.on('agent:status', (d: { agent_id?: string; room_id?: string; status?: string; message?: string; display_name?: string }) => {
      if (d?.agent_id) setBotIds((b) => (b.has(d.agent_id!) ? b : new Set(b).add(d.agent_id!)));
      setAiRuns((m) => applyAgentStatus(m, d, roomIdsRef.current, Date.now()));
    });
    // ★ 監査 (3): 入っている部屋が変わった (出さないの切り替え・入った・外された) → 一覧と直近を取り直し、外れた部屋の行を落とす
    const refresh = () => { void loadRecent().catch(() => {}); };
    s.on('monitor:rooms-changed', refresh);
    s.on('room:added', refresh);
    s.on('room:removed', refresh);
    return () => { alive = false; clearInterval(termsTimer); s.removeAllListeners(); s.disconnect(); };
  }, [user, arrive]);

  // 止めていたのを戻したら、溜めた分を流れに入れる
  useEffect(() => {
    if (paused || pending.length === 0) return;
    setRows((r) => mergeRows(r, pending));
    setPending([]);
  }, [paused, pending]);

  // ---- 図 ----
  const selectTermRef = useRef<(id: string | null) => void>(() => {});
  useEffect(() => {
    if (!hasGraph || !gwrap.current || !gcanvas.current || !gpanel.current || !greset.current) return;
    const g = createWordGraph({
      wrap: gwrap.current, canvas: gcanvas.current, panel: gpanel.current, resetBtn: greset.current,
      terms: terms.terms, links: terms.links,
      scale: () => scaleRef.current,
      onSelect: (id) => selectTermRef.current(id),
      onHot: setHotCount,
      rowsFor: (id) => visibleRef.current.filter((r) => matcherRef.current.find(displayText(r)).includes(id)).length,
      reducedMotion: prefersReducedMotion(),
    });
    graphRef.current = g;
    return () => { g.destroy(); graphRef.current = null; };
  }, [hasGraph, terms, day]);
  // 読み込んだ行に出ている言葉は「今日話に出た」に数える (光らせはしない)
  useEffect(() => { const g = graphRef.current; if (!g) return; for (const ids of rowTerms.values()) ids.forEach((t) => g.markHot(t)); }, [rowTerms, hasGraph]);
  useEffect(() => { graphRef.current?.refreshPanel(); }, [visible]);

  // ---- 会話の窓 ----
  // ★ 60 秒さわらなければ、会話の窓・詳細・部屋の絞り込みを戻す (壁の画面は全部の流れに戻る、§4.5)
  const [idleTimer] = useState(() => createIdleTimer(IDLE_CLOSE_MS, () => { closeConvRef.current(); closeDetailRef.current(); setRoomFilter(null); }));
  const idle = useRef(idleTimer);
  const closeConv = useCallback(() => {
    const wasOpen = selIdRef.current !== null;   // 開いていなければ流れの位置はそのまま (カードを押しただけで上に戻さない)
    selIdRef.current = null;
    setSelId(null); setCtx(null); setCtxError(null);
    graphRef.current?.setRowTerms([]);
    idle.current.stop();
    if (wasOpen && rowsEl.current) rowsEl.current.scrollTop = 0;
  }, []);
  const closeConvRef = useRef(closeConv);
  closeConvRef.current = closeConv;
  // ---- §4.5 カードの詳細 (会話の窓と同じ場所。同時には開かない) ----
  const closeDetail = useCallback(() => { setDetail(null); if (selIdRef.current === null) idle.current.stop(); }, []);
  const closeDetailRef = useRef(closeDetail);
  closeDetailRef.current = closeDetail;
  const openDetail = useCallback((k: CardKey) => {
    if (detailRef.current === k) { closeDetail(); return; }
    closeConvRef.current();
    setDetail(k);
    idle.current.touch();
  }, [closeDetail]);
  const touch = useCallback(() => { if (selId !== null || detail !== null) idle.current.touch(); }, [selId, detail]);

  const openConv = useCallback((m: MonitorMessage) => {
    setDetail(null);   // §4.5 会話の窓を開いたら詳細は閉じる
    selIdRef.current = m.id;
    setSelId(m.id); setCtx(null); setCtxError(null);
    const ids = matcherRef.current.find(displayText(m));
    graphRef.current?.setRowTerms(ids);
    ids.forEach((t, k) => setTimeout(() => graphRef.current?.ignite(t), k * 160));
    fluidRef.current?.add(roomColor(m.room_id), true);
    idle.current.touch();
    api.getMonitorContext(m.id, CONTEXT_BEFORE, CONTEXT_AFTER)
      // ★ 監査 (2): 今選んでいる行の答えだけを入れる (続けて選んだ・閉じた後に届いた答えは捨てる)
      .then((c) => { if (selIdRef.current === m.id) setCtx({ room: c.room, focus_id: c.focus_id, messages: c.messages as MonitorMessage[] }); })
      .catch((e: { status?: number }) => { if (selIdRef.current === m.id) setCtxError(e?.status === 404 ? 'この投稿はモニターでは開けません' : '会話を読めませんでした'); });
  }, []);

  useEffect(() => () => idle.current.stop(), []);
  const remainingMs = useCallback(() => idle.current.remainingMs(), []);
  // 行を選ぶ (同じ行ならたたむ)。★ 監査 (9) 行の部品に渡すので、変わらない関数にする
  const pickRef = useRef<(r: MonitorMessage) => void>(() => {});
  const onPick = useCallback((r: MonitorMessage) => pickRef.current(r), []);
  // 選んだ投稿を真ん中に
  useEffect(() => {
    if (!ctx || !cvBody.current) return;
    const f = cvBody.current.querySelector<HTMLElement>('.msg.focus');
    if (f) cvBody.current.scrollTop = f.offsetTop - cvBody.current.clientHeight / 2 + f.offsetHeight / 2;
  }, [ctx]);

  // 図で言葉を選ぶ → 流れをその言葉で絞り込む (選んでいる行にその言葉が無ければ会話を閉じる)
  selectTermRef.current = (id) => {
    setTermFilter(id);
    if (id !== null && selId !== null && !(rowTerms.get(selId) ?? []).includes(id)) closeConv();
    if (id !== null && rowsEl.current) rowsEl.current.scrollTop = 0;
  };

  // ---- 鍵 ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (detailRef.current !== null) closeDetail();
        else if (selId !== null) closeConv();
        else if (graphRef.current?.selected()) graphRef.current.select(null);
        else graphRef.current?.resetView();
        return;
      }
      if (selId === null || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      e.preventDefault();
      const vis = visibleRef.current; const k = vis.findIndex((r) => r.id === selId);
      const nx = vis[k + (e.key === 'ArrowDown' ? 1 : -1)];
      if (nx) { openConv(nx); rowsEl.current?.querySelector(`[data-id="${CSS.escape(nx.id)}"]`)?.scrollIntoView({ block: 'nearest' }); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selId, closeConv, openConv, closeDetail]);

  if (isLoading) return <div className="loading">読み込み中...</div>;
  if (!user) return <Navigate to="/login" />;

  const selRow = selId ? rows.find((r) => r.id === selId) ?? pending.find((r) => r.id === selId) : undefined;
  const selRoom = ctx?.room.id ?? selRow?.room_id;
  selRoomRef.current = selRoom;
  pickRef.current = (r) => (r.id === selId ? closeConv() : openConv(r));
  const rc = selRoom ? roomColor(selRoom) : undefined;
  const liveText = selId !== null ? '止めています (会話を表示中)' : hovering ? '止めています (読み中)' : conn === 'reconnecting' ? 'つなぎ直し中' : conn === 'connecting' ? 'つないでいます' : '流れています';
  const tf = termFilter ? kindStyle(termKind.get(termFilter) ?? '') : null;

  return (
    <div className="monitor-page" style={{ ['--u' as string]: scale }}>
      <canvas className="mon-fluid" ref={fluidCanvas} aria-hidden="true" />
      <div className="mon-app">
        <header className="mon-header">
          <div className="logo">Tealus <small>モニター</small></div>
          <Pulse rows={rows} summary={summary} stale={summaryStale} />
          <div className="grow" />
          {conn === 'reconnecting' && <span className="reconn">つなぎ直し中</span>}
          <div className="filters">
            {FILTERS.map((f) => (
              <button key={f.k} type="button" className={`chip${filter === f.k ? ' on' : ''}`} onClick={() => setFilter(f.k)}>{f.label}</button>
            ))}
          </div>
          <span className="who-am-i" title="一般の人が見ると、その人の入っている部屋だけが流れます">見ている人: {user.display_name} (部屋 {rooms.length})</span>
          <Clock />
        </header>

        <StatusCards summary={summary} stale={summaryStale} aiRuns={aiRuns} roomName={roomNameOf} onOpen={openDetail} active={detail} />

        <main ref={mainEl} className={`mon-main${selId !== null || detail !== null ? ' open' : ''}${hasGraph ? '' : ' no-graph'}`}
          style={colRatio !== null ? { gridTemplateColumns: splitTemplate(colRatio) } : undefined}>
          <section className="stream">
            <div className="stream-head">
              <span className={`live${paused || conn !== 'ok' ? ' paused' : ''}`}>{liveText}</span>
              <span className="exp">見えている部屋の投稿を 1 行ずつ、新しいものが上から入る (マウスを乗せると止まる・行を選ぶと右に会話{hasGraph ? '、出てきた言葉は右下の図で光る' : ''})</span>
            </div>
            {roomFilter && (
              <div className="termbar">
                <button type="button" className="tchip" style={{ ['--kc' as string]: roomColor(roomFilter) }} title="部屋での絞り込みをやめる" onClick={() => setRoomFilter(null)}>
                  部屋で絞り込み: <b>{roomNameOf(roomFilter)}</b> <span className="muted">(読み込んである分だけ)</span><span className="tx">✕</span>
                </button>
                <span>{visible.length} 行</span>
              </div>
            )}
            {termFilter && tf && (
              <div className="termbar">
                <button type="button" className="tchip" style={{ ['--kc' as string]: tf.c }} title="絞り込みをやめる" onClick={() => graphRef.current?.select(null)}>
                  言葉で絞り込み: <b>{termFilter}</b><span className="tx">✕</span>
                </button>
                <span>{visible.length ? `${visible.length} 行 · ${tf.name}` : tf.name}</span>
              </div>
            )}
            <div className="rows" ref={rowsEl} onMouseEnter={hoverOn} onMouseMove={hoverOn} onMouseLeave={hoverOff}>
              {pending.length > 0 && (
                <button type="button" className="newbar" onClick={() => { if (rowsEl.current) rowsEl.current.scrollTop = 0; }}>新着 {pending.length} 件 ▲ 上へ</button>
              )}
              {termFilter && visible.length === 0 && <div className="empty">この言葉が出た行はまだありません</div>}
              {!termFilter && rows.length === 0 && <div className="empty">{conn === 'ok' ? 'まだ投稿がありません' : '読み込み中…'}</div>}
              {visible.map((r) => {
                const cls = ['row', freshIds.has(r.id) ? 'new' : '', r.id === selId ? 'sel' : '', selRoom && r.room_id === selRoom && r.id !== selId ? 'same' : ''].filter(Boolean).join(' ');
                return (
                  <Row key={r.id} r={r} kind={messageKind(r, botIds)} cls={cls}
                    roomName={r.room_name ?? rooms.find((x) => x.id === r.room_id)?.name ?? '—'}
                    matcher={matcher} termKind={termKind} termFilter={termFilter} onPick={onPick} />
                );
              })}
            </div>
          </section>

          <Splitter orientation="vertical" containerRef={mainEl} value={colRatio} fallback={SPLIT_COL.fallback} min={SPLIT_COL.min} max={SPLIT_COL.max}
            onChange={setColRatio} onCommit={commitColRatio} onActivity={touch} label="流れと右の境界" />

          <div className="side" ref={sideEl} onMouseMove={touch} onWheel={touch}
            style={hasGraph && rowRatio !== null ? { gridTemplateRows: splitTemplate(rowRatio), transition: 'none' } : undefined}>   {/* ★ 見直し 1: 人が決めた割合ではアニメーションしない (線が指に遅れる) */}
            <aside className="conv" style={rc ? { ['--rc' as string]: rc } : undefined}>
              {detail !== null && summary ? (
                <CardDetail k={detail} summary={summary} stale={summaryStale} aiRuns={aiRuns} rows={rows} roomName={roomNameOf}
                  onRoom={(id) => { if (!roomIdsRef.current.has(id)) return; setRoomFilter(id); touch(); if (rowsEl.current) rowsEl.current.scrollTop = 0; }}
                  onRow={(m) => openConv(m)} onClose={closeDetail} />
              ) : selId === null ? (
                <div className="conv-empty"><b>会話</b>行を選ぶと、その前後の会話がここに出ます{hasGraph && <small>下の図で言葉を選ぶと、左の流れをその言葉で絞り込みます</small>}</div>
              ) : (
                <>
                  <div className="conv-head">
                    <div className="conv-room"><i /><span>{ctx?.room.name ?? selRow?.room_name ?? '—'}</span></div>
                    <button type="button" className="x" title="閉じる (Esc)" onClick={closeConv}>✕</button>
                    <div className="conv-meta">選んだ投稿の前後{selRow && (rowTerms.get(selRow.id)?.length ?? 0) > 0 ? ` ・ 図で光っている言葉 ${rowTerms.get(selRow.id)!.length}` : ''}</div>
                  </div>
                  <div className="conv-body" ref={cvBody}>
                    {ctxError && <div className="conv-note">{ctxError}</div>}
                    {!ctx && !ctxError && <div className="conv-note">読み込み中…</div>}
                    {ctx?.messages.map((m, k) => {
                      const ai = messageKind(m, botIds) === 'ai';
                      const name = m.sender_display_name ?? '—';
                      const showDay = k === 0 || new Date(ctx.messages[k - 1].created_at).toDateString() !== new Date(m.created_at).toDateString();
                      const d = new Date(m.created_at);
                      return (
                        <div key={m.id}>
                          {showDay && <div className="day"><span>{d.getMonth() + 1}月{d.getDate()}日</span></div>}
                          <div className={`msg${ai ? ' ai' : ''}${m.id === ctx.focus_id ? ' focus' : ''}`} style={{ animationDelay: `${Math.min(k, 12) * 35}ms` }}>
                            <div className="av" style={{ background: roomColor(m.sender_id) }}>{name.slice(0, 1)}</div>
                            <div>
                              <div className="nm"><b>{name}</b>{hhmm(m.created_at)}</div>
                              <div className="bub">
                                {m.type === 'voice' && <span className="tag voice">声</span>}
                                {(m.type === 'image' || m.type === 'video') && <span className="tag img">{m.type === 'video' ? '動画' : '写真'}{m.media?.length ? ` ${m.media.length}` : ''}</span>}
                                {isTranscribing(m) && !displayText(m)
                                  ? <span className="pending">文字起こし中</span>
                                  : <Rich text={displayText(m)} matcher={matcher} kindOf={termKind} onTerm={(id) => { graphRef.current?.select(graphRef.current.selected() === id ? null : id); touch(); }} />}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="conv-foot">
                    {selRoom && <a className="btn" href={`/rooms/${selRoom}`} data-reload="1">この部屋を開く ↗</a>}
                    <span className="keys">
                      <IdleRing remainingMs={remainingMs} />
                      <kbd>↑</kbd><kbd>↓</kbd> 前後の行　<kbd>Esc</kbd> 閉じる
                    </span>
                  </div>
                </>
              )}
            </aside>

            {hasGraph && (
              <Splitter orientation="horizontal" containerRef={sideEl} value={rowRatio} fallback={SPLIT_ROW.fallback} min={SPLIT_ROW.min} max={SPLIT_ROW.max}
                onChange={setRowRatio} onCommit={commitRowRatio} onActivity={touch} label="会話と言葉の図の境界" />
            )}
            {hasGraph && (
              <section className="gpane">
                <div className="gpane-head">
                  <h3>言葉のつながり</h3>
                  <span className="note">組織の辞書の全体。光るのは、見えている投稿に出た言葉</span>
                  <span className="gstat">言葉<b>{terms.terms.length}</b></span>
                  <span className="gstat">つながり<b>{terms.links.length}</b></span>
                  <span className="gstat">今日話に出た<b>{hotCount}</b></span>
                </div>
                <div className="gwrap" ref={gwrap}>
                  <canvas ref={gcanvas} className="gcanvas" />
                  <div className="glegend">
                    {Object.values(KIND_STYLE).map((v) => <span key={v.name}><i style={{ background: v.c, color: v.c }} />{v.name}</span>)}
                  </div>
                  <button type="button" className="greset" ref={greset}>全体に戻す</button>
                  <div className="gpanel" ref={gpanel} />
                </div>
              </section>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
