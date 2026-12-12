import { useLocalToday, TASKS_CHANGED } from '../../hooks/useLocalToday';
import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useMultiTalkStore, roomClickAction } from '../../stores/multiTalkStore';
import { useAuthStore } from '../../stores/authStore';
import { useRoomStore, bindRoomsChannel } from '../../stores/roomStore';
import { useConfirm, notifyFailure } from '../../stores/confirmStore';
import { api } from '../../services/api';
import { getSocket } from '../../services/socket';
import CreateRoom from './CreateRoom';
import { LONG_PRESS_TIMEOUT } from '../../constants/ui';
import { canCreateRoom, isGuest } from '../../utils/permissions';
import { Search, Plus, Columns, ListChecks } from 'lucide-react';
import BottomNav from '../common/BottomNav';
import type { Room } from '../../types';
import { useEscapeToClose } from '../../hooks/useEscapeToClose';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import './RoomList.css';
import { roomPreview } from '../../utils/replyQuote';
import { roomTabs, filterRoomsByTab, hiddenRoomsInTab, loadRoomTab, saveRoomTab } from '../../utils/roomTabs';
import { countOverdue } from '../../utils/taskDue';
import { formatDateSmartYear } from '../../utils/format';
import { roomDisplayName } from '../../utils/roomName';

// ★ 6/7 Day 22 PM: room 一覧 tab 切替 (= user voice 13:1X、Option C 同型 class 複製)
// ★ 2026-11-13: タブの決まりは utils/roomTabs.ts (お客様の部屋のタブ・窓口のいる部屋をほかのタブから外す・選んだタブを覚える)

// rooms 一覧 API はプレビュー用に last_message_content を返す (types.ts の Room には未定義)
type RoomRow = Room & { last_message_content?: string | null };

// アイコンの無い部屋に出す 1 文字。見た目の 1 文字で取る (charAt(0) は絵文字を半分に割る)。英字は大文字に
function roomInitial(name: string | null | undefined): string {
  const first = Array.from((name || '').trim())[0];
  return first ? first.toUpperCase() : '';
}

interface RoomContextMenuState {
  x: number;
  y: number;
  roomId: string;
  roomName: string;
  isHidden: boolean;
  /** ★ 改善ループ 148: 自分の通知を切っているか (長押しの「通知を切る / 戻す」) */
  pushMuted: boolean;
}

function RoomList() {
  const { user } = useAuthStore();
  const { rooms, fetchRooms, error } = useRoomStore();

  // ★ 一覧の取り直しの結果を、同じ人の他のタブと分け合う (2026-11-01)
  useEffect(() => { if (user?.id) bindRoomsChannel(user.id); }, [user?.id]);

  // ★ タスク 33: 「タスク」のボタンに期限切れの件数 (docs/16 §5)。一覧を開くたびに 1 回引く。引けなければ出さない
  const [overdueTasks, setOverdueTasks] = useState(0);
  const [openTasks, setOpenTasks] = useState(0);
  const guest = isGuest(user);
  // ★ 改善ループ 141: 最初の 1 回しか引かず、PC で一覧を出しっぱなしだと日付が変わっても・タスクを済みにしても数字が古いままだった。
  //   日付が変わったとき・タスクの画面で直したとき (合図) に引き直す
  const today = useLocalToday();
  const [tasksTick, setTasksTick] = useState(0);
  useEffect(() => {
    const on = () => setTasksTick((n) => n + 1);
    window.addEventListener(TASKS_CHANGED, on);
    // ★ 改善ループ 153: 画面が表に戻ったときも数え直す (AI が足した分・別の端末で済みにした分が、日付が変わるまで出なかった)
    const onVisible = () => { if (document.visibilityState === 'visible') on(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { window.removeEventListener(TASKS_CHANGED, on); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
  useEffect(() => {
    if (!user?.id || guest) return;
    let alive = true;
    (async () => {
      try {
        const data = await api.listTasks();
        if (alive) {
          setOverdueTasks(countOverdue(data.tasks || [], today));
          // ★ 残りの件数 (12-05 小野さん判断、docs/16 §5)。タスクの画面の見出しと同じ数え方 (済みと保留は数えない)
          setOpenTasks((data.tasks || []).filter((t) => t.status !== 'done' && t.section !== 'held').length);
        }
      } catch { /* 数字が出ないだけ。一覧の画面は邪魔しない */ }
    })();
    return () => { alive = false; };
  }, [user?.id, guest, today, tasksTick]);
  const confirm = useConfirm();
  const [showCreate, setShowCreate] = useState(false);
  // ★ リファクタリングループ 21 (12-01): 部屋の画面と同じ useOnlineStatus を使う。以前は自前の写しで、
  //   「一度切れてからつながったら取り直す」(改善ループ 36) が抜けていた = 切れている間に帰った相手の緑丸が一覧だけ残った
  const { onlineUsers } = useOnlineStatus();
  const [contextMenu, setContextMenu] = useState<RoomContextMenuState | null>(null);
  // #655 一覧の下の「隠した部屋」を開いているか (覚えない。開くたびに畳んだ状態から)
  const [showHidden, setShowHidden] = useState(false);
  const tabs = useMemo(() => roomTabs(rooms), [rooms]);
  const [chosenTab, setChosenTab] = useState<string>(() => loadRoomTab(['all', 'direct', 'group', 'customer']));
  // ★ 覚えていたタブが今は出ていない (お客様の部屋が無くなった) ときは「すべて」を見せる
  const activeTab = tabs.some((t) => t.key === chosenTab) ? chosenTab : 'all';
  const setActiveTab = (key: string) => { setChosenTab(key); saveRoomTab(key); };
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // #485-6 右クリック (長押し) メニューを Esc でも閉じる (外のクリックだけだった)
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  useEscapeToClose(!!contextMenu, closeContextMenu);
  const navigate = useNavigate();
  // ★ #502 `/multi` ではこの一覧でパネルを開く (以前は MultiTalk に別の一覧があり、ここで押すとマルチトークを抜けた)
  const { pathname } = useLocation();
  const onMulti = roomClickAction(pathname) === 'panel';
  const openRoomIds = useMultiTalkStore((s) => s.openRoomIds);
  const tasksOpen = useMultiTalkStore((s) => s.tasksOpen);

  useEffect(() => {
    fetchRooms();
  }, [fetchRooms]);

  // ★ 部屋の一覧の同期と新着の音は hooks/useRoomListLiveSync に移し、外枠 (DesktopShell) が 1 回だけ呼ぶ (構造改善 6-3、2026-12-03)

  const formatTime = (dateStr: string | null | undefined) => {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    const now = new Date();
    const isToday = date.toDateString() === now.toDateString();
    if (isToday) {
      return date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    }
    return formatDateSmartYear(dateStr, { month: 'short', now });   // ★ 改善ループ 161: 今年でなければ年つき (1 年以上前の最終投稿が今年に見えた)
  };

  const getPreview = (room: RoomRow) => roomPreview(room);   // ★ #586 スタンプは UUID を出さない

  const getRoomDisplayName = (room: RoomRow) => {
    if (room.type === 'group') return `${room.name}（${room.member_count}）`;
    return roomDisplayName(room, 'ダイレクトメッセージ');
  };

  return (
    <div className="room-list-container">
      <header className="room-list-header">
        <h1>トーク</h1>
        <div className="room-list-header-actions">
          {screen.width >= 1024 && (
            <button className="icon-button" onClick={() => navigate('/multi')} title="マルチトーク">
              <Columns size={20} />
            </button>
          )}
          <button className="icon-button" onClick={() => navigate('/search')} title="検索">
            <Search size={20} />
          </button>
          {!isGuest(user) && (
            // ★ docs/16 §5.1 マルチトークでは画面を移らず、右の帯を出し入れする
            <button className={onMulti && tasksOpen ? 'icon-button active' : 'icon-button'}
              onClick={() => (onMulti ? useMultiTalkStore.getState().toggleTasks() : navigate('/tasks'))} title="タスク"
              aria-pressed={onMulti ? tasksOpen : undefined}>
              <ListChecks size={20} />
              {openTasks > 0 && <span className="icon-badge-count" aria-label={`残り ${openTasks} 件`}>{openTasks > 99 ? '99+' : openTasks}</span>}
              {overdueTasks > 0 && <span className="icon-badge-overdue" aria-label={`期限切れ ${overdueTasks} 件`}>{overdueTasks}</span>}
            </button>
          )}
          {canCreateRoom(user) && (
            <button className="icon-button" onClick={() => setShowCreate(true)} title="新規作成">
              <Plus size={20} />
            </button>
          )}
        </div>
      </header>

      {error && <div className="error-bar">{error}</div>}
      <div className="room-list-user-info" onClick={() => navigate('/profile')} style={{ cursor: 'pointer' }}>
        {user?.avatar_url ? (
          <img src={`/media/${user.avatar_url}`} alt="" className="room-list-avatar" />
        ) : (
          <span className="room-list-avatar-placeholder">{user?.display_name?.charAt(0)}</span>
        )}
        {user?.display_name}（{user?.login_id}）
      </div>

      {/* ★ 6/7 Day 22 PM: tab 切替 (= room.type direct/group filter、HomePage 同型 pattern) */}
      <div className="room-list-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            className={`room-list-tab ${activeTab === tab.key ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
            {!!tab.unreadRooms && <span className="room-list-tab-badge">{tab.unreadRooms}</span>}
          </button>
        ))}
      </div>

      {(() => {
        const filteredRooms = filterRoomsByTab(rooms, activeTab);
        const hiddenRooms = hiddenRoomsInTab(rooms, activeTab);
        const renderRoom = (room: RoomRow) => (
          <div
            key={room.id}
            className={onMulti && openRoomIds.includes(room.id) ? 'room-item open-in-panel' : 'room-item'}
            onClick={() => {
              if (contextMenu) return;
              // #238: PC layout (#237) で sidebar 永続 mount のため、room click 後の
              // 未読 clear が自動で来ない。ChatRoom mount で markVisibleAsRead が
              // server cursor を進めるので、ここで optimistic に local state を更新。
              if ((room.unread_count ?? 0) > 0) {
                useRoomStore.getState().updateRoomInList(room.id, { unread_count: 0 });
              }
              if (onMulti) {
                // ★ #502 パネルの見出しは部屋の名前だけ (グループの人数は付けない。以前の MultiTalk と同じ)
                const name = roomDisplayName(room, room.type === 'group' ? '' : 'DM');
                useMultiTalkStore.getState().requestOpen({ id: room.id, name });
                return;
              }
              navigate(`/rooms/${room.id}`);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setContextMenu({ x: e.clientX, y: e.clientY, roomId: room.id, roomName: getRoomDisplayName(room), isHidden: !!room.is_hidden, pushMuted: !!room.push_muted });
            }}
            onTouchStart={(e) => {
              longPressTimer.current = setTimeout(() => {
                const touch = e.touches[0];
                setContextMenu({ x: touch.clientX, y: touch.clientY, roomId: room.id, roomName: getRoomDisplayName(room), isHidden: !!room.is_hidden, pushMuted: !!room.push_muted });
              }, LONG_PRESS_TIMEOUT);
            }}
            onTouchEnd={() => { if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; } }}
            onTouchMove={() => { if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; } }}
          >
            <div className="room-avatar">
              {room.type === 'direct' && room.partner_avatar_url ? (
                <img src={`/media/${room.partner_avatar_url}`} alt="" className="room-avatar-img" />
              ) : room.type === 'group' && room.icon_url ? (
                <img src={`/media/${room.icon_url}`} alt="" className="room-avatar-img" />
              ) : (
                // ★ アイコンが無い部屋は名前の最初の 1 文字 (2026-11-23)。名前が空のときだけ絵に戻る
                roomInitial(room.type === 'group' ? room.name : room.partner_display_name)
                  || (room.type === 'group' ? '👥' : '👤')
              )}
              {room.type === 'direct' && room.partner_id && onlineUsers.has(room.partner_id) && (
                <span className="online-dot" />
              )}
            </div>
            <div className="room-info">
              <div className="room-top-row">
                <span className="room-name">{getRoomDisplayName(room)}</span>
                <span className="room-time">{formatTime(room.last_message_at)}</span>
              </div>
              <div className="room-bottom-row">
                <span className="room-preview">{getPreview(room)}</span>
                {(room.unread_count ?? 0) > 0 && (
                  <span className="room-unread">{room.unread_count}</span>
                )}
              </div>
            </div>
          </div>
        );
        return (
      <div className="room-list">
        {/* 読み込みに失敗したとき (上に帯) は「トークがありません」を出さない (失敗と空を同じ画面にしない。改善ループ 153) */}
        {filteredRooms.length === 0 && hiddenRooms.length === 0 && !(error && rooms.length === 0) && (
          <div className="room-list-empty">
            {rooms.length === 0 ? (
              // ★ 部屋を作れない人 (ゲスト) には + が無いので、招待を待つ文にする (2026-10-29 小野さん判断 6)
              canCreateRoom(user)
                ? <>トークがありません。<br />+ボタンから新しいトークを始めましょう。</>
                : <>まだトークがありません。<br />招待されるとここに出ます。</>
            ) : (
              <>該当するトークがありません。</>
            )}
          </div>
        )}
        {filteredRooms.map(renderRoom)}
        {/* #655 自分の一覧から隠した部屋。新しい投稿が来ると本体が is_hidden=false を返すので、上の並びに自動で戻る */}
        {hiddenRooms.length > 0 && (
          <div className='room-list-hidden'>
            <button className='room-list-hidden-toggle' onClick={() => setShowHidden((v) => !v)}>
              {showHidden ? '▾' : '▸'} 隠した部屋（{hiddenRooms.length}）
            </button>
            {showHidden && hiddenRooms.map(renderRoom)}
          </div>
        )}
      </div>
        );
      })()}

      {showCreate && <CreateRoom onClose={() => setShowCreate(false)} />}

      {contextMenu && (
        <div className="room-context-overlay" onClick={() => setContextMenu(null)}>
          <div
            className="room-context-menu"
            style={{ top: contextMenu.y, left: Math.min(contextMenu.x, window.innerWidth - 180) }}
            onClick={e => e.stopPropagation()}
          >
            <button className="room-context-item" onClick={async () => {
              const roomId = contextMenu.roomId;
              const roomName = contextMenu.roomName;
              setContextMenu(null);
              const ok = await confirm({
                body: `「${roomName}」の未読をすべて既読にしますか？`,
                okLabel: '既読化',
              });
              if (ok) {
                try {
                  await api.request('POST', `/rooms/${roomId}/read/all`);
                  // ★ つながっていれば取り直さない。本体の unread:changed がこのタブにも届く (改善ループ 38、2 本取っていた)
                  if (!getSocket()?.connected) fetchRooms();
                } catch (err) {
                  console.error('Mark all read error:', err);
                  notifyFailure('既読化', err);
                }
              }
            }}>
              ✓ すべて既読
            </button>
            {/* #655 自分の一覧からだけ隠す。ほかの人の一覧・メッセージ・検索は変わらない。新しい投稿が来たら自動で戻る */}
            <button className="room-context-item" onClick={async () => {
              const { roomId, isHidden } = contextMenu;
              setContextMenu(null);
              try {
                const r = await api.setRoomHidden(roomId, !isHidden);
                useRoomStore.getState().updateRoomInList(roomId, { is_hidden: r.is_hidden });
              } catch (err) {
                console.error('Hide room error:', err);
                notifyFailure(isHidden ? '一覧に戻す' : '一覧から隠す', err);
              }
            }}>
              {contextMenu.isHidden ? '↩ 一覧に戻す' : '🙈 一覧から隠す'}
            </button>
            {/* ★ 改善ループ 148 (11-30 承認 5): 部屋ごとの通知オフを長押しからも (以前は部屋の「≡」の奥だけで、使っていたのは 2 人) */}
            <button className="room-context-item" onClick={async () => {
              const { roomId, pushMuted } = contextMenu;
              setContextMenu(null);
              try {
                const r = await api.setRoomNotification(roomId, !pushMuted);
                useRoomStore.getState().updateRoomInList(roomId, { push_muted: r.push_muted });
              } catch (err) {
                console.error('Room notification error:', err);
                notifyFailure(pushMuted ? '通知を戻す' : '通知を切る', err);
              }
            }}>
              {contextMenu.pushMuted ? '🔔 このルームの通知を戻す' : '🔕 このルームの通知を切る'}
            </button>
          </div>
        </div>
      )}

      <BottomNav />
    </div>
  );
}

export default RoomList;
