import { useState, useEffect, useRef } from 'react';
import { Rnd } from 'react-rnd';
import { useNavigate } from 'react-router-dom';
import { LayoutGrid, X, Columns, PanelLeftClose, Menu, Maximize2, Minimize2, Square, MonitorSmartphone, GripHorizontal, ArrowDownToLine, ListChecks, Move } from 'lucide-react';
import { useMultiTalkStore, type MultiTalkRoomRef } from '../../stores/multiTalkStore';
import { useRoomStore } from '../../stores/roomStore';
import { useAuthStore } from '../../stores/authStore';
import { useConfirm } from '../../stores/confirmStore';
import { MINIMIZED_HEIGHT, asNormal, toggleMinimize, toggleMaximize, onBarDoubleClick, fitIntoArea, type PanelWindowState } from './panelWindow';
import TaskPage from '../tasks/TaskPage';
import { findInsertTarget, insertPanel, layoutPanels, readPlacementMode, type InsertHint, type LayoutMode, type PlacementMode } from './panelOrder';
import './MultiTalk.css';
import { isGuest as isGuestRole } from '../../utils/permissions';

/*
 * ★ #502 (2026-10-05) 部屋の一覧は持たない。左の RoomList (DesktopShell) 1 つだけで、
 *   `/multi` ではそこで押すと「開いて」が店 (multiTalkStore) に置かれ、ここで受け取ってパネルにする。
 *   以前は自前の一覧 (.multi-sidebar) を持っていて、#237 で PC 全体の一覧が入ってから
 *   「トーク」が 2 つ並んでいた (左端で押すとマルチトークを抜けた)。
 *   未読の数え方も自前で持っていたが、RoomList が新着のたびにサーバーから取り直すので要らない
 */


/** これより小さい動きはクリック扱い (差し込み・並べ直しをしない)。手のぶれで動いてしまう分 */
const DRAG_THRESHOLD = 4;

/** 開いているトークパネル 1 枚分 (localStorage 'multiTalkPanels' に永続化) */
interface TalkPanel extends PanelWindowState {
  id: number;
  roomId: string;
  roomName: string;
  /** docs/16 §5.1 タスクの帯の「元の会話」から開いたとき、最初に飛ぶ発言。★ 覚えない (保存するときに外す。開き直すたびに飛ばない) */
  msgId?: string;
  // x / y / width / height、#503 minimized (帯に名前を出す)、#504 maximized と戻す先は PanelWindowState
}

/**
 * パネルの置き場は人ごと (2026-10-27 小野さん判断)。★ 以前は端末に 1 つ ('multiTalkPanels') で、
 * 同じ PC で別の人が入ると前の人のパネルが開いた。前の置き場は、最初に開いた人へ 1 度だけ移して消す
 */
const LEGACY_PANELS_KEY = 'multiTalkPanels';
const panelsKey = (userId: string) => `${LEGACY_PANELS_KEY}:${userId}`;
function loadPanels(userId: string): TalkPanel[] {
  try {
    const saved = localStorage.getItem(panelsKey(userId));
    if (saved !== null) return JSON.parse(saved) as TalkPanel[];
    const legacy = localStorage.getItem(LEGACY_PANELS_KEY);
    if (legacy === null) return [];
    localStorage.removeItem(LEGACY_PANELS_KEY);
    return JSON.parse(legacy) as TalkPanel[];
  } catch { return []; }
}

function MultiTalk() {
  const navigate = useNavigate();
  const userId = useAuthStore((s) => s.user?.id ?? 'anon');
  // ★ 改善ループ 138: お客様はタスクを使えない (本体も 403)。左の一覧と同じく、ここでもボタンと帯を出さない
  const isGuest = useAuthStore((s) => isGuestRole(s.user));
  const pendingOpen = useMultiTalkStore((s) => s.pendingOpen);
  const sidebarHidden = useMultiTalkStore((s) => s.sidebarHidden);
  const tasksOpen = useMultiTalkStore((s) => s.tasksOpen);
  const tasksWidth = useMultiTalkStore((s) => s.tasksWidth);
  const [panels, setPanels] = useState<TalkPanel[]>(() => loadPanels(userId));
  const [activePanel, setActivePanel] = useState<number | null>(null);
  const [interacting, setInteracting] = useState(false);
  // ★ ドラッグ中に「ここで離すと、この前 / 後ろに入る」を見せる (2026-10-06)
  const [dropHint, setDropHint] = useState<InsertHint | null>(null);
  // ★ 12-22 タスク 173: 置き方 (タイル / 横並び / 自由)。自由のときは離した所へ置くだけで、差し込み・並べ直しをしない
  const [placement, setPlacement] = useState<PlacementMode>(() => readPlacementMode(localStorage.getItem('multiTalkLayout')));
  const choosePlacement = (mode: PlacementMode) => {
    localStorage.setItem('multiTalkLayout', mode);
    setPlacement(mode);
  };
  const containerRef = useRef<HTMLDivElement | null>(null);
  const panelCounter = useRef(panels.length > 0 ? Math.max(...panels.map(x => x.id)) : 0);

  // panels 変更時に localStorage に保存。★ #502 開いている部屋を左の一覧の印のために店へ知らせる
  useEffect(() => {
    try { localStorage.setItem(panelsKey(userId), JSON.stringify(panels.map(({ msgId: _drop, ...p }) => p))); } catch { /* 保存領域が使えないだけ */ }
    useMultiTalkStore.getState().setOpenRoomIds(panels.map(p => p.roomId));
  }, [panels, userId]);

  // ★ #535 部屋の改名をパネルの名前 (最小化した帯・title) に反映する。以前は開いたときの名前のままだった。
  //   名前の無い部屋 (1 対 1) は開いたときの相手の名前を残す
  const rooms = useRoomStore((s) => s.rooms);
  useEffect(() => {
    setPanels((prev) => {
      let changed = false;
      // ★ 部屋の一覧に無い部屋 (外された・入っていない) のパネルは閉じる (2026-10-27 小野さん判断)。以前はエラーを出し続けた。
      //   一覧が空 (読み込み前・失敗) のときは閉じない
      const ids = new Set(rooms.map((r) => r.id));
      const kept = rooms.length > 0 ? prev.filter((p) => ids.has(p.roomId)) : prev;
      if (kept.length !== prev.length) changed = true;
      const next = kept.map((p) => {
        const name = rooms.find((r) => r.id === p.roomId)?.name;
        if (!name || name === p.roomName) return p;
        changed = true;
        return { ...p, roomName: name };
      });
      return changed ? next : prev;
    });
  }, [rooms]);

  // PC PWA: マルチトーク画面ではウィンドウを広げ、パネルを自動整列
  useEffect(() => {
    if (!window.matchMedia('(display-mode: standalone)').matches) return;
    const prevWidth = window.outerWidth;
    const prevHeight = window.outerHeight;

    // 前回のサイズを復元、なければ画面幅に合わせる
    const savedSize = JSON.parse(localStorage.getItem('multiTalkWindowSize') || 'null') as { width?: number; height?: number } | null;
    const width = savedSize?.width || Math.min(screen.width, 1400);
    const height = savedSize?.height || window.outerHeight;

    window.resizeTo(width, height);
    setTimeout(() => rearrange(), 300);

    // ウィンドウサイズ変更時に保存
    const saveSize = () => {
      localStorage.setItem('multiTalkWindowSize', JSON.stringify({
        width: window.outerWidth,
        height: window.outerHeight,
      }));
    };
    window.addEventListener('resize', saveSize);

    return () => {
      window.removeEventListener('resize', saveSize);
      saveSize(); // 離脱時にも保存
      window.resizeTo(prevWidth, prevHeight);
    };
  }, []);

  // ★ #502 左の一覧 (RoomList) で押された部屋を受け取ってパネルにする
  useEffect(() => {
    if (!pendingOpen) return;
    const room = useMultiTalkStore.getState().takeOpen();
    if (room) openPanel(room);
    // openPanel は panels を読むので、押されたときの最新の panels で動く (pendingOpen が変わるたび)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpen]);

  // パネル追加
  const openPanel = (room: MultiTalkRoomRef) => {
    // 既に開いていればフォーカス
    const existing = panels.find(p => p.roomId === room.id);
    if (existing) {
      setActivePanel(existing.id);
      // ★ docs/16 §5.1 帯の「元の会話」: 開いているパネルの中で元の発言へ移る (11-27 16:11 利用者。最初は前に出すだけで移らなかった)。
      //   部屋の画面の message:scroll-to (#256 返信の引用を押したときと同じ口。読み込んでいなければ前後を読み直して移る)。
      //   最小化していたら元に戻す (帯だけでは見えない)
      if (room.msgId) {
        if (existing.minimized) setPanels(prev => prev.map(p => p.id === existing.id ? toggleMinimize(p) : p));
        const frame = containerRef.current?.querySelector<HTMLIFrameElement>(`iframe[data-panel-id="${existing.id}"]`);
        const win = frame?.contentWindow as (Window & typeof globalThis) | null | undefined;
        try { win?.dispatchEvent(new win.CustomEvent('message:scroll-to', { detail: { id: room.msgId } })); } catch { /* 中が別オリジンへ移っている */ }
      }
      return;
    }

    const container = containerRef.current;
    const cw = container ? container.clientWidth : 800;
    const ch = container ? container.clientHeight : 600;
    const width = Math.min(500, cw - 40);
    const height = Math.min(ch - 40, 800);
    const offset = (panels.length % 5) * 30;

    const newPanel: TalkPanel = {
      id: ++panelCounter.current,
      roomId: room.id,
      roomName: room.name || 'DM',
      ...(room.msgId ? { msgId: room.msgId } : {}),
      x: 20 + offset,
      y: 20 + offset,
      width,
      height,
    };

    setPanels(prev => [...prev, newPanel]);
    setActivePanel(newPanel.id);
    // 未読はその場で 0 にする処理を RoomList が押したときにしている (#238 と同じ)
  };

  // ★ docs/16 §5.1 タスクの帯を出す・幅を変えると置き場が狭くなる。帯の下へはみ出たパネルだけ内側へ寄せる (ほかは動かさない)
  useEffect(() => {
    const c = containerRef.current;
    if (!c) return;
    const cw = c.clientWidth, ch = c.clientHeight;
    setPanels((prev) => {
      const next = prev.map((p) => fitIntoArea(p, cw, ch));
      return next.some((p, i) => p !== prev[i]) ? next : prev;
    });
  }, [tasksOpen, tasksWidth]);

  // ★ docs/16 §5.1 帯の左の境目をつまんで幅を変える。動かしている間はパネルの中 (iframe) に指を取られないよう interacting にする
  const startTasksResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = useMultiTalkStore.getState().tasksWidth;
    setInteracting(true);
    const move = (ev: PointerEvent) => useMultiTalkStore.getState().setTasksWidth(startWidth + (startX - ev.clientX));
    const up = () => {
      setInteracting(false);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // パネル閉じる
  // ★ #700 パネル (同じオリジンの iframe) に吹き出しの中の直しの保存していない文があれば、閉じる前に確かめる。
  //   iframe を外しても beforeunload は走らないので、中の置き場に直に聞く (docs/tealus_voice_ui_wireframe.md §7.1 約束 5)
  //   ★ マルチトークを出る (シングルモードに戻る) ときも全パネルで同じ。部屋の一覧から外れた部屋のパネルは保存できないので聞かない
  const confirmClose = useConfirm();
  const frameUnsaved = (frame: HTMLIFrameElement | null | undefined): boolean => {
    try { return !!(frame?.contentWindow as unknown as { __tealusHasUnsavedInlineEdit?: () => boolean } | null)?.__tealusHasUnsavedInlineEdit?.(); } catch { return false; /* 読めないだけ */ }
  };
  const confirmDropUnsaved = (body: string) => confirmClose({ body, okLabel: '閉じる' });
  const leaveMulti = async () => {
    const frames = Array.from(containerRef.current?.querySelectorAll<HTMLIFrameElement>('iframe') ?? []);
    if (frames.some(frameUnsaved) && !await confirmDropUnsaved('保存していない文字起こしの直しがあるパネルがあります。シングルモードに戻ると消えます。')) return;
    navigate('/talk');
  };
  const closePanel = async (id: number) => {
    const frame = containerRef.current?.querySelector<HTMLIFrameElement>('iframe[data-panel-id="' + id + '"]');
    if (frameUnsaved(frame) && !await confirmDropUnsaved('このパネルに、保存していない文字起こしの直しがあります。閉じると消えます。')) return;
    setPanels(prev => prev.filter(p => p.id !== id));
    if (activePanel === id) setActivePanel(null);
  };

  // 現在の配置モードで再整列
  // ★ 12-22 タスク 173: 自由のときは並べ直さない (人が置いた所を守る)。
  //   ただし前の大きな窓で置いたパネルが置き場の外に残るとつかめなくなるので、はみ出た分だけ内側へ寄せる
  //   (タスクの帯を出したときと同じ fitIntoArea。収まっているパネルは動かない。fable 監査 22 周目の任意 1)
  const rearrange = () => {
    const mode = readPlacementMode(localStorage.getItem('multiTalkLayout'));
    if (mode !== 'free') { arrange(mode); return; }
    const c = containerRef.current;
    if (!c) return;
    const cw = c.clientWidth, ch = c.clientHeight;
    setPanels((prev) => {
      const next = prev.map((p) => fitIntoArea(p, cw, ch));
      return next.some((p, i) => p !== prev[i]) ? next : prev;
    });
  };

  // 一括整列。★ 計算は panelOrder.layoutPanels (ドラッグで差し込んだ後の並べ直しと同じ)。
  //   #504 整列したら新しい大きさが「普通」(最小化・最大化と戻す先は消す)
  const arrange = (mode: LayoutMode) => {
    const container = containerRef.current;
    if (!container || panels.length === 0) return;
    setPanels(prev => layoutPanels(prev, mode, container.clientWidth, container.clientHeight));
  };
  const arrangeTile = () => arrange('tile');
  const arrangeColumns = () => arrange('columns');

  /** ドラッグの事象から、パネルの置き場の座標を出す (マウス・タッチの両方) */
  const dropPoint = (e: MouseEvent | TouchEvent): { x: number; y: number } | null => {
    const c = containerRef.current;
    if (!c) return null;
    const src = 'changedTouches' in e ? (e.changedTouches[0] ?? e.touches[0]) : e;
    if (!src) return null;
    const r = c.getBoundingClientRect();
    return { x: src.clientX - r.left + c.scrollLeft, y: src.clientY - r.top + c.scrollTop };
  };

  // ★ #504 最大化したときの位置と大きさ = パネルの置き場いっぱい
  const maxArea = () => {
    const c = containerRef.current;
    return { x: 4, y: 4, width: (c?.clientWidth ?? 0) - 8, height: (c?.clientHeight ?? 0) - 8 };
  };

  // ★ #504 最大化 ⇄ 元に戻す / 最小化 ⇄ 元に戻す。戻す先は直前の位置と大きさ (panelWindow.ts)。
  //   以前は「普通サイズ」ボタンで決まった大きさにするだけだった
  const maximizePanel = (id: number) => {
    const area = maxArea();
    setPanels(prev => prev.map(p => p.id === id ? toggleMaximize(p, area) : p));
  };

  const minimizePanel = (id: number) => {
    setPanels(prev => prev.map(p => p.id === id ? toggleMinimize(p) : p));
  };

  // 帯のダブルクリック: 最小化中なら戻す、それ以外は読みやすい大きさ (幅は 480 以上ならそのまま・高さは置き場の半分。2026-10-27、panelWindow.ts)。
  // ★ 1 回のクリックでは戻さない (帯はドラッグのつかみ)
  const barDoubleClick = (id: number) => {
    const area = maxArea();
    setPanels(prev => prev.map(p => p.id === id ? onBarDoubleClick(p, area) : p));
  };

  // #507 全パネルを一番下へ。instant = 一度に合わせる (滑らかな動きは裏では止まる、#506)。
  //   最小化中のパネルも送る (戻したときに下にいる)
  const scrollAllToBottom = () => {
    containerRef.current?.querySelectorAll('iframe').forEach(frame => {
      const win = frame.contentWindow as (Window & typeof globalThis) | null;
      win?.dispatchEvent(new win.CustomEvent('scroll:bottom', { detail: { instant: true } }));
    });
  };

  return (
    <div className="multi-talk">
      {/* ツールバー（常に表示） */}
      <div className="multi-toolbar">
        {/* ★ #502 左の一覧 (RoomList) を隠す / 出す。パネルを広く使う役目は以前の「サイドバー」と同じ */}
        <button onClick={() => useMultiTalkStore.getState().toggleSidebar()} title={sidebarHidden ? '一覧を出す' : '一覧を隠す'}>
          {sidebarHidden ? <Menu size={18} /> : <PanelLeftClose size={18} />}
        </button>
        <div className="multi-toolbar-divider" />
        {/* ★ 12-22 タスク 173: 置き方を 3 つから選ぶ。選んでいるものに印 (タイル・横並びは押すたびに並べ直す) */}
        <button className={placement === 'tile' ? 'active' : ''} aria-pressed={placement === 'tile'}
          onClick={() => { choosePlacement('tile'); arrangeTile(); }} title="タイル整列"><LayoutGrid size={18} /></button>
        <button className={placement === 'columns' ? 'active' : ''} aria-pressed={placement === 'columns'}
          onClick={() => { choosePlacement('columns'); arrangeColumns(); }} title="横並び整列"><Columns size={18} /></button>
        <button className={placement === 'free' ? 'active' : ''} aria-pressed={placement === 'free'}
          onClick={() => choosePlacement('free')} title="自由に置く"><Move size={18} /></button>
        {/* ★ #507 開いている全パネルを一番下へ。中身は同じオリジンの iframe なので、部屋の画面の scroll:bottom を直接送る */}
        <button onClick={scrollAllToBottom} title="すべて最下部へ"><ArrowDownToLine size={18} /></button>
        {/* ★ docs/16 §5.1 右の帯にタスク一覧 (左の一覧を隠していても出し入れできるよう、ここにも置く) */}
        {!isGuest && <button className={tasksOpen ? 'active' : ''} onClick={() => useMultiTalkStore.getState().toggleTasks()}
          title={tasksOpen ? 'タスクを隠す' : 'タスクを出す'} aria-pressed={tasksOpen}><ListChecks size={18} /></button>}
        <div className="multi-toolbar-divider" />
        <button onClick={() => { void leaveMulti(); }} title="シングルモードに戻る"><MonitorSmartphone size={18} /></button>
      </div>

      <div className="multi-panels" ref={containerRef}>
        {panels.length === 0 && (
          <div className="multi-empty">左のルーム一覧からルームを選択してください</div>
        )}
        {panels.map(panel => (
          <Rnd
            key={panel.id}
            position={{ x: panel.x, y: panel.y }}
            size={{ width: panel.width, height: panel.height }}
            minWidth={320}
            // ★ #503 最小化中は最小の高さも帯の高さに。300 のままだと min-height で引き戻され、
            //   最小化が #123 以来効いていなかった (高さは 40 にしていたが画面は 300 のまま)
            minHeight={panel.minimized ? MINIMIZED_HEIGHT : 300}
            enableResizing={!panel.minimized}
            bounds="parent"
            dragHandleClassName="multi-panel-header"
            // ★ 帯の中のボタン (最小化・最大化・閉じる) ではドラッグを始めない (2026-10-09)。
            //   押して離すだけで「ドラッグして離した」になり、閉じる前に下のパネルへの差し込み + 並べ直しが走って、
            //   閉じた後に隙間が残っていた
            cancel=".multi-panel-btns"
            onDragStart={() => setInteracting(true)}
            onDrag={(e) => {
              if (placement === 'free') return;   // ★ タスク 173: 自由のときは差し込まないので、線も出さない
              const pt = dropPoint(e as MouseEvent | TouchEvent);
              const hint = pt ? findInsertTarget(panels, panel.id, pt) : null;
              setDropHint(h => (h?.targetId === hint?.targetId && h?.side === hint?.side ? h : hint));
            }}
            onDragStop={(e, d) => {
              setInteracting(false);
              setDropHint(null);
              // ★ 帯をクリックしただけ (動かしていない) なら何もしない (2026-10-09)。
              //   重なったパネルの帯をクリックして前に出しただけで、差し込み + 並べ直しが走っていた
              if (Math.abs(d.x - panel.x) < DRAG_THRESHOLD && Math.abs(d.y - panel.y) < DRAG_THRESHOLD) return;
              // ★ 別のパネルの上で離したら、その前 / 後ろへ差し込んで、今の整列のやり方で並べ直す。
              //   何もない所なら今までどおり、そこに置く
              // ★ 12-22 タスク 173: 自由のときは、どこで離してもそこに置くだけ (整列した後は置き場が埋まっていて、
              //   動かしただけで毎回並べ直していた)
              const pt = placement === 'free' ? null : dropPoint(e as MouseEvent | TouchEvent);
              const hint = pt ? findInsertTarget(panels, panel.id, pt) : null;
              const c = containerRef.current;
              if (hint && c && placement !== 'free') {
                setPanels(prev => layoutPanels(insertPanel(prev, panel.id, hint), placement, c.clientWidth, c.clientHeight));
                return;
              }
              setPanels(prev => prev.map(p => p.id === panel.id ? { ...p, x: d.x, y: d.y } : p));
            }}
            onResizeStart={() => setInteracting(true)}
            onResizeStop={(e, dir, ref, delta, pos) => {
              setInteracting(false);
              // ★ #504 手でリサイズしたら新しい大きさが「普通」
              setPanels(prev => prev.map(p => p.id === panel.id ? {
                ...asNormal(p),
                width: parseInt(ref.style.width),
                height: parseInt(ref.style.height),
                x: pos.x,
                y: pos.y,
              } : p));
            }}
            onMouseDown={() => setActivePanel(panel.id)}
            style={{ zIndex: activePanel === panel.id ? 10 : 1 }}
          >
            {dropHint?.targetId === panel.id && (
              <div className={`multi-insert-line ${dropHint.side}`} aria-hidden="true" />
            )}
            <div className={`multi-panel ${activePanel === panel.id ? 'active' : ''} ${dropHint?.targetId === panel.id ? 'insert-target' : ''}`}>
              {/* ★ #503 帯はドラッグのつかみ (中身は iframe なので、中の見出しではつかめない)。
                    部屋の名前は中の見出しに出るので、ここには最小化したときだけ出す (帯しか見えないため)。
                    色は #123 の「つかむ帯と部屋の見出しをはっきり区別する」で濃い灰色のまま */}
              <div className="multi-panel-header" title={panel.roomName} aria-label={panel.roomName}
                onDoubleClick={() => barDoubleClick(panel.id)}>
                {panel.minimized
                  ? <span className="multi-panel-title">{panel.roomName}</span>
                  : <GripHorizontal className="multi-panel-grip" size={14} aria-hidden="true" />}
                {/* ★ #504 ボタンのダブルクリックを帯へ伝えない (帯のダブルクリックの動きが起きてしまう) */}
                <div className="multi-panel-btns" onDoubleClick={(e) => e.stopPropagation()}>
                  {/* ★ #504 最小化・最大化は押し直すと「元に戻す」。「普通サイズ」ボタンは無くした */}
                  <button className="multi-panel-btn" onClick={(e) => { e.stopPropagation(); minimizePanel(panel.id); }}
                    title={panel.minimized ? '元に戻す' : '最小化'}>
                    {panel.minimized ? <Square size={12} /> : <Minimize2 size={12} />}
                  </button>
                  <button className="multi-panel-btn" onClick={(e) => { e.stopPropagation(); maximizePanel(panel.id); }}
                    title={panel.maximized && !panel.minimized ? '元に戻す' : '最大化'}>
                    {panel.maximized && !panel.minimized ? <Square size={12} /> : <Maximize2 size={12} />}
                  </button>
                  <button className="multi-panel-close" onClick={(e) => { e.stopPropagation(); closePanel(panel.id); }} title="閉じる"><X size={12} /></button>
                </div>
              </div>
              <div style={{ position: 'relative', flex: 1, overflow: 'hidden' }}>
                <iframe
                  className="multi-panel-iframe"
                  data-panel-id={panel.id}
                  src={`/rooms/${panel.roomId}?embed=true${panel.msgId ? `&msg=${encodeURIComponent(panel.msgId)}` : ''}`}
                  title={panel.roomName}
                  // ★ 中を押したら、このパネルを有効にして最前面へ (2026-10-25)。iframe の中の操作は親の onMouseDown に届かない。
                  //   同じオリジンなので中の window で拾う。部屋を移るたびに中の window が入れ替わるので、読み込みのたびに付け直す
                  //   ★ 中のリンクで別のサイトへ移ったときは中の window に触れられない (SecurityError)。そのときは付けない
                  onLoad={(e) => {
                    try {
                      e.currentTarget.contentWindow?.addEventListener('pointerdown', () => setActivePanel(panel.id), true);
                    } catch { /* 別オリジン */ }
                  }}
                  style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 'none', pointerEvents: interacting ? 'none' : 'auto' }}
                />
                {interacting && <div style={{ position: 'absolute', inset: 0 }} />}
              </div>
            </div>
          </Rnd>
        ))}
      </div>

      {tasksOpen && !isGuest && (
        <aside className="multi-tasks" style={{ width: `${tasksWidth}px` }} aria-label="タスク">
          <div className="multi-tasks-grip" onPointerDown={startTasksResize} title="つまんで幅を変える" aria-hidden="true" />
          <div className="multi-tasks-body">
            <TaskPage embedded onOpenSource={openPanel} />
          </div>
        </aside>
      )}
    </div>
  );
}

export default MultiTalk;
