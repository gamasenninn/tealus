import { useState, useEffect, useRef, useCallback, useLayoutEffect } from 'react';
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { canUseVoiceChat } from '../../utils/permissions';
import { useAuthStore } from '../../stores/authStore';
import { useRoomStore } from '../../stores/roomStore';
import { useMessageStore } from '../../stores/messageStore';
import { useSocketSync } from '../../hooks/useSocketSync';
import { useMessageScroll } from '../../hooks/useMessageScroll';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { getSocket } from '../../services/socket';
import { api } from '../../services/api';
import { useVoiceContinuousPlay } from '../../hooks/useVoiceContinuousPlay';
import { useAppPanel } from '../../hooks/useAppPanel';
import { useAppPassUrl } from '../../hooks/useAppPassUrl';
import MessageBubble from './MessageBubble';
import MessageInput from './MessageInput';
import MemberList from './MemberList';
import DateSeparator from './DateSeparator';
import DateJumpCalendar from './DateJumpCalendar';
import { groupByDay, jumpToDate } from '../../utils/dateJump';
import { scrollIntoContainer } from '../../utils/scrollWithin';
import { findUnreadStartId } from '../../utils/unreadLine';
import { showComposer } from '../../utils/roomComposer';
import { composerShift } from '../../utils/composerShift';
import { SCROLL_NEAR_BOTTOM } from '../../constants/ui';
import UnreadSeparator from './UnreadSeparator';
import { ArrowLeft, Search, Image, ChevronDown, ChevronUp, Phone, PhoneCall, Radio, Mic, ExternalLink } from 'lucide-react';
import { openAppInNewTab } from '../../utils/openAppInNewTab';
import CallConfirmModal from '../call/CallConfirmModal';
import VoiceChatView from '../voicechat/VoiceChatView';
import { useTransceiver } from '../../hooks/useTransceiver';
import TransceiverErrorBoundary from './TransceiverErrorBoundary';
import MessageErrorBoundary from './MessageErrorBoundary';
import AgentCancelButton from './AgentCancelButton';
import { isCancellableStatus } from '../../utils/agentStatus';
import { roomSearchAction } from '../../utils/searchNav';
import { useCapabilityStore } from '../../stores/capabilityStore';
import './ChatRoom.css';
import { isEmbeddedInSameApp } from '../../utils/embedded';
import { useRoomRemovedRedirect } from '../../hooks/useRoomRemovedRedirect';


/** socket 'call:status' payload */
interface CallStatusPayload {
  roomId: string;
  active: boolean;
  state: string;
  count: number;
}

function ChatRoom() {
  const { roomId } = useParams() as { roomId: string };
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const { user } = useAuthStore();
  const { currentRoom, members, lastReadMessageId, error: roomError } = useRoomStore();
  const { messages, error: messageError, isLoading: messagesLoading, roomId: messagesRoomId } = useMessageStore();
  const [showMembers, setShowMembers] = useState(false);
  const [showCallConfirm, setShowCallConfirm] = useState(false);
  // #405 Realtime 音声会話 (docs/08 §12)。専用画面なので、開いている間はトーク画面を覆う
  const [showVoiceChat, setShowVoiceChat] = useState(false);
  // #476 日付の札を押したら、その日を入れてカレンダーを開く
  const [calendarDate, setCalendarDate] = useState<string | null>(null);
  const { showAppPanel, setShowAppPanel, activeAppIndex, setActiveAppIndex, appUrls } = useAppPanel(currentRoom, roomId);
  // #607 「通行証を添える」が付いたアプリは、通行証つきの入口 URL で開く (docs/11 §5.3)
  const appFrameSrc = useAppPassUrl(roomId, appUrls[activeAppIndex], activeAppIndex, showAppPanel);
  useVoiceContinuousPlay(messages, roomId);

  // Search params
  const targetMsgId = searchParams.get('msg');
  const searchKeyword = searchParams.get('q');
  // ★ 改善ループ 139: パネルの中で検索結果から部屋へ戻ると embed=true が落ちていた。親が同じ Tealus の画面ならパネルとして扱う
  const isEmbed = searchParams.get('embed') === 'true' || isEmbeddedInSameApp();
  useEffect(() => {
    if (targetMsgId && messages.length > 0) {
      setTimeout(() => {
        const el = document.querySelector(`[data-msg-id="${targetMsgId}"]`);
        if (el) {
          scrollIntoContainer(el, { block: 'center' });   // ★ メッセージ欄の中だけ動かす (マルチトークで親の画面まで動いていた)
          el.classList.add('highlight-msg');
          setTimeout(() => el.classList.remove('highlight-msg'), 3000);
        }
      }, 200);
    }
  }, [targetMsgId, messages.length]);

  // #256: reply 引用 tap → 元 message へ scroll + highlight
  // CustomEvent 'message:scroll-to' を MessageBubble / VoiceBubble の bubble-reply onClick から dispatch
  // 現 viewport に居れば即 scroll、不在なら fetchMessages around で再 load してから scroll
  useEffect(() => {
    const tryScroll = (id: string) => {
      const el = document.querySelector(`[data-msg-id="${id}"]`);
      if (el) {
        scrollIntoContainer(el, { block: 'center', behavior: 'smooth' });
        el.classList.add('highlight-msg');
        setTimeout(() => el.classList.remove('highlight-msg'), 3000);
        return true;
      }
      return false;
    };
    const handler = async (e: Event) => {
      const { id } = (e as CustomEvent<{ id?: string }>).detail || {};
      if (!id) return;
      if (tryScroll(id)) return;
      // 未 load: around fetch で再 render → 再 query
      await useMessageStore.getState().fetchMessages(roomId, id);
      setTimeout(() => tryScroll(id), 200);
    };
    window.addEventListener('message:scroll-to', handler);
    return () => window.removeEventListener('message:scroll-to', handler);
  }, [roomId]);

  // Custom hooks
  const { typingUsers, agentStatus } = useSocketSync(roomId, targetMsgId);
  useRoomRemovedRedirect(roomId, isEmbed);   // ★ #533 この部屋から外れたらトーク一覧へ
  const { messagesEndRef, messagesContainerRef, loadMoreSentinelRef, handleScroll } = useMessageScroll(roomId);
  // 11-28 利用者の案 A (マルチトークのパネル): 広げた入力欄にいちばん下の投稿が隠れる。下を見ていたら、その高さぶん上にずらす
  const [composerPad, setComposerPad] = useState(0);
  const composerPadRef = useRef(0);
  const pinAfterPad = useRef(false);
  const handleComposerOverlap = useCallback((overlap: number) => {
    const c = messagesContainerRef.current;
    if (!c) return;
    const next = composerShift(c, overlap, composerPadRef.current);
    pinAfterPad.current = next > 0 && c.scrollHeight - c.scrollTop - c.clientHeight < SCROLL_NEAR_BOTTOM;
    composerPadRef.current = next;
    setComposerPad(next);
  }, [messagesContainerRef]);
  useLayoutEffect(() => {
    const c = messagesContainerRef.current;
    if (c && pinAfterPad.current) { c.scrollTop = c.scrollHeight; pinAfterPad.current = false; }
  }, [composerPad, messagesContainerRef]);
  const { onlineUsers } = useOnlineStatus();
  const transceiver = useTransceiver(roomId);
  const realtimeVoiceAvailable = useCapabilityStore((s) => s.realtimeVoiceAvailable);
  const [callStatus, setCallStatus] = useState<{ state: string; count: number } | null>(null); // { state: 'waiting'|'active', count }

  // 通話ステータスのリスナー
  useEffect(() => {
    const socket = getSocket();
    if (!socket) return;

    // 初回取得
    socket.emit('call:getStatus', { roomId });

    const handleStatus = (data: CallStatusPayload) => {
      if (data.roomId !== roomId) return;
      setCallStatus(data.active ? { state: data.state, count: data.count } : null);
    };
    socket.on('call:status', handleStatus);
    return () => { socket.off('call:status', handleStatus); };
  }, [roomId]);

  const getRoomTitle = () => {
    if (!currentRoom) return '';
    if (currentRoom.type === 'group') return currentRoom.name;
    const partner = members.find((m) => m.user_id !== user!.id);
    return partner?.display_name || 'トーク';
  };

  const getMemberCount = () => {
    if (!currentRoom || currentRoom.type !== 'group') return null;
    // ★ 利用停止の人は数えない (部屋一覧の「（N）」・メンバー一覧と同じ。改善ループ 26 回目)
    return members.filter((m) => m.is_active !== false).length;
  };

  // 「ここから未読」の線を出す投稿 (既読の最後より後の、自分以外の最初の投稿)。日ごとのまとまりをまたいで決める
  const unreadStartId = findUnreadStartId(messages, lastReadMessageId, user!.id);

  const getPartnerOnline = () => {
    if (!currentRoom || currentRoom.type !== 'direct') return false;
    const partner = members.find(m => m.user_id !== user!.id);
    return partner ? onlineUsers.has(partner.user_id) : false;
  };

  return (
    <div className={`chat-container ${isEmbed ? 'embed' : ''}`}>
      <header className="chat-header">
        {!isEmbed && <button className="chat-back" onClick={() => window.history.length > 1 ? navigate(-1) : navigate('/talk')}><ArrowLeft size={22} /></button>}
        <div className="chat-header-info">
          <span className="chat-header-title">{getRoomTitle()}</span>
          {getMemberCount() && (
            <span className="chat-header-count">{getMemberCount()}人</span>
          )}
          {getPartnerOnline() && (
            <span className="chat-header-online">オンライン</span>
          )}
        </div>
        {realtimeVoiceAvailable && !callStatus && (
          <button
            className={`chat-header-btn ${transceiver.isConnected ? 'transceiver-active' : ''}`}
            onClick={() => transceiver.isConnected ? transceiver.disconnect() : transceiver.connect()}
            title={transceiver.isConnected ? 'トランシーバー切断' : 'トランシーバー接続'}
          >
            <Radio size={16} />
          </button>
        )}
        {realtimeVoiceAvailable && (callStatus ? (
          <button className="chat-header-btn call-status-btn" onClick={() => setShowCallConfirm(true)} title="通話に参加">
            <PhoneCall size={16} />
            <span className="call-status-label">{callStatus.state === 'waiting' ? '待機中' : '通話中'}</span>
          </button>
        ) : (
          <button className="chat-header-btn" onClick={() => setShowCallConfirm(true)} title="通話" aria-label="通話"><Phone size={18} /></button>
        ))}
        {/* #405 Realtime 音声会話 (docs/08 §12)。★ 開けたルームにだけ出す — 既定 false なので
            開けていないルームではボタンは 1 つも増えない。トランシーバー接続中は音が重なるので出さない */}
        {currentRoom?.voice_conversation_enabled && canUseVoiceChat(user) && !transceiver.isConnected && !callStatus && (
          <button
            className="chat-header-btn"
            onClick={() => setShowVoiceChat(true)}
            title="AI と話す"
            aria-label="AI と話す"
          >
            <Mic size={18} />
          </button>
        )}
        <button className="chat-header-btn" onClick={() => navigate(`/rooms/${roomId}/gallery`)} title="ファイル" aria-label="ファイル"><Image size={18} /></button>
        {/* #472 検索結果から来た部屋では、新しく積まずに前の検索画面へ戻る (← 2 回で元の部屋に戻れる) */}
        <button className="chat-header-btn" onClick={() => {
          const a = roomSearchAction(location.state, roomId);
          if (a.type === 'back') navigate(-1); else navigate(a.to);
        }} title="検索" aria-label="検索"><Search size={18} /></button>
        {/* ★ 2026-10-08 DM にも出す (中身は個人設定だけ、MemberList)。それまで DM の通知を切る手段が無かった */}
        {currentRoom && (
          <button className="chat-header-btn" onClick={() => setShowMembers(true)} title="メンバー・設定 (このルームの通知もここ)" aria-label="メンバー・設定">≡</button>
        )}
      </header>

      {(roomError || messageError) && (
        <div className="error-bar">{roomError || messageError}</div>
      )}

      <div
        className="chat-messages"
        ref={messagesContainerRef}
        onScroll={handleScroll}
        style={showAppPanel && appUrls.length > 0 ? { flex: 100 - (appUrls[activeAppIndex]?.ratio || 50) } : undefined}
      >
          <div ref={loadMoreSentinelRef} style={{ height: 1 }} />
        {/* ★ 便が 0 件の部屋 (作った直後など) は真っ白だった (2026-10-29 小野さん判断 6)。読み込みが終わってから出す */}
        {messages.length === 0 && messagesRoomId === roomId && !messagesLoading && !messageError && (
          <div className="chat-empty">まだメッセージはありません</div>
        )}
        {/* #476 日ごとのまとまりに入れ、先頭の札を上に貼り付ける (押すとカレンダー) */}
        {groupByDay(messages).map((g, gi, all) => (
          // ★ key は日付 (+ 同じ日が離れて 2 回出たときの番号)。先頭の投稿の id を入れると、古い投稿を
          //   読み足したときに key が変わり、その日のまとまりを丸ごと作り直す (画像・動画がちらつく)
          <div key={`${g.day}#${all.slice(0, gi).filter((x) => x.day === g.day).length}`} className="day-group" data-date={g.firstCreatedAt}>
            <DateSeparator date={g.firstCreatedAt} sticky onClick={() => setCalendarDate(g.day)} />
            {g.messages.map((msg) => (
              <div key={msg.id} data-msg-id={msg.id}>
                {msg.id === unreadStartId && <UnreadSeparator />}
                <MessageErrorBoundary messageId={msg.id}>
                  <MessageBubble message={msg} isOwn={msg.sender_id === user!.id} searchKeyword={searchKeyword} />
                </MessageErrorBoundary>
              </div>
            ))}
          </div>
        ))}
        {composerPad > 0 && <div className="chat-composer-pad" style={{ height: composerPad, flexShrink: 0 }} aria-hidden="true" />}
        <div ref={messagesEndRef} />
      </div>

      <TransceiverErrorBoundary>
        {transceiver.isConnected && transceiver.remoteSpeaker && (
          <div className="transceiver-indicator">
            🔊 {'█'.repeat(Math.round(transceiver.remoteAudioLevel * 10))}{'░'.repeat(10 - Math.round(transceiver.remoteAudioLevel * 10))} {transceiver.remoteSpeaker}
          </div>
        )}
        {transceiver.audioBlocked && (
          <button
            type="button"
            className="audio-unlock-banner"
            onClick={() => transceiver.unlockAudio()}
            title="ブラウザの autoplay 制限により音声再生が止められています。クリックで有効化"
          >
            🔊 音声を有効化（ブラウザ制限解除）
          </button>
        )}
      </TransceiverErrorBoundary>

      {(Object.keys(typingUsers).length > 0 || agentStatus) && (
        <div className="typing-indicator">
          {agentStatus
            ? `${agentStatus.display_name}: ${agentStatus.message || agentStatus.status}`
            : `${Object.values(typingUsers).join(', ')}が入力中...`}
          {/* ★ 非 null = 何か表示中、だが「走行中」とは限らない。cc-bridge の受領表示 (relayed) は
              別セッションへ中継しただけで、止められる処理が無い (2026-08-30 の回帰)。
              判定は utils/agentStatus に閉じ込めてある */}
          {agentStatus && isCancellableStatus(agentStatus.status) && <AgentCancelButton roomId={roomId} />}
        </div>
      )}

      {appUrls.length > 0 && (
        <div
          className={`app-panel ${showAppPanel ? 'expanded' : 'collapsed'}`}
          style={showAppPanel ? { flex: appUrls[activeAppIndex]?.ratio || 50 } : undefined}
        >
          <div className="app-panel-tabs">
            {appUrls.map((app, i) => (
              <button
                key={i}
                className={`app-panel-tab ${activeAppIndex === i ? 'active' : ''}`}
                onClick={() => { setActiveAppIndex(i); setShowAppPanel(true); }}
              >
                {app.title}
              </button>
            ))}
            {/* ★ 別のタブで開く (2026-11-15、EC の管理画面を PC で全画面に。docs/11 §5.3) */}
            {appUrls[activeAppIndex] && (
              <button
                className="app-panel-toggle app-panel-newtab"
                onClick={() => {
                  const app = appUrls[activeAppIndex];
                  void openAppInNewTab(app, () => api.getAppPass(roomId, activeAppIndex, app.url));
                }}
                title="別のタブで開く"
                aria-label="別のタブで開く"
              >
                <ExternalLink size={15} />
              </button>
            )}
            <button
              className="app-panel-toggle"
              onClick={() => setShowAppPanel(!showAppPanel)}
              title={showAppPanel ? 'アプリを閉じる' : 'アプリを開く'}
              aria-label={showAppPanel ? 'アプリを閉じる' : 'アプリを開く'}
            >
              {showAppPanel ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
            </button>
          </div>
          {showAppPanel && (
            <iframe
              className="app-panel-iframe"
              src={appFrameSrc}
              title={appUrls[activeAppIndex]?.title}
              allow="microphone; camera; autoplay; fullscreen"
            />
          )}
        </div>
      )}

      {/* ★ #494-3 開けなかった部屋では入力欄を出さない (送ってもサーバーが捨てる) */}
      {/* ★ key={roomId}: 部屋を移ったら入力欄を作り直す (改善ループ 64、#649 A-2)。パソコンの 2 列の画面ではこの画面が
          作り直されないので、下書き・録音・送信中の状態が次の部屋へ持ち越され、そのまま別の部屋へ送れた。
          利用者の判断 (2026-11-18): 下書きは部屋ごとに残さず消す */}
      {showComposer(roomError) && <MessageInput key={roomId} roomId={roomId} transceiver={transceiver} collapsible={isEmbed} onOverlapChange={isEmbed ? handleComposerOverlap : undefined} />}

      {showMembers && (
        <MemberList roomId={roomId} onClose={() => setShowMembers(false)} />
      )}
      {calendarDate && (
        <DateJumpCalendar
          roomId={roomId}
          initialDate={calendarDate}
          onClose={() => setCalendarDate(null)}
          onPick={(date) => {
            setCalendarDate(null);
            void jumpToDate(roomId, date, {
              getFirst: (r, d) => api.getFirstMessageOfDay(r, d),
              dispatch: (id) => window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id } })),
            });
          }}
        />
      )}
      {showVoiceChat && (
        <VoiceChatView
          roomId={roomId!}
          roomName={currentRoom?.name || 'このルーム'}
          onClose={() => setShowVoiceChat(false)}
        />
      )}

      {showCallConfirm && (
        <CallConfirmModal
          onConfirm={({ video, audio }) => {
            setShowCallConfirm(false);
            const socket = getSocket();
            if (socket) {
              socket.emit('call:start', { roomId });
              window.dispatchEvent(new CustomEvent('call:start', { detail: { roomId, video, audio } }));
            }
          }}
          onCancel={() => setShowCallConfirm(false)}
        />
      )}
    </div>
  );
}

export default ChatRoom;
