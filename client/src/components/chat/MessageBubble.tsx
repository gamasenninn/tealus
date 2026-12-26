import { isSentToAgent, isTextSentToAgent, isAgentSendFromOwnText, isAgentSendFromOwnVoice } from '../../utils/sentToAgent';
import { useState, useRef, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useMessageStore } from '../../stores/messageStore';
import { useRoomStore } from '../../stores/roomStore';
import { useAuthStore } from '../../stores/authStore';
import { useAgentStore } from '../../stores/agentStore';
import { api } from '../../services/api';
import ImageGrid from '../media/ImageGrid';
import ImageViewer from '../media/ImageViewer';
import VoiceBubble from './VoiceBubble';
import FormBubble from './FormBubble';
import { parseForm } from '../../utils/parseForm';
import { renderMentions } from '../../utils/highlight';
import { formatClockTime } from '../../utils/format';
import ContextMenu from './ContextMenu';
import type { ContextMenuItem } from './ContextMenu';
import LinkPreview from './LinkPreview';
import TagModal from '../tags/TagModal';
import TodoMenu from '../todo/TodoMenu';
import ForwardModal from './ForwardModal';
import TextSelectModal from './TextSelectModal';
import TtsButton from './TtsButton';
import { LONG_PRESS_TIMEOUT } from '../../constants/ui';
import { Megaphone } from 'lucide-react';
import { useMessageTags } from '../../hooks/useMessageTags';
import MessageEditModal from './MessageEditModal';
import VoiceEditModal from './VoiceEditModal';
import { isInsideInlineEditor } from '../../utils/inlineEdit';
import { onOpenSource } from '../../utils/formSource';
import MediaAudio from '../media/MediaAudio';
import { audioAttachmentEditorProps } from './audioAttachmentEditor';
import { editableAudioAttachmentMessages } from '../../utils/voiceNav';
import EditHistoryModal from './EditHistoryModal';
import SystemMessage from './SystemMessage';
import type { MessageEditEntry } from '../../utils/editHistory';
import { buildContextMenuItems } from '../../hooks/useContextMenuItems';
import Markdown from 'react-markdown';
import { MARKDOWN_PLUGINS } from '../../utils/markdownPlugins';
import type { MediaItem, Message, Reaction } from '../../types';
import { quoteText } from '../../utils/replyQuote';
import './MessageBubble.css';
import { notifyFailure } from '../../stores/confirmStore';
import { canEditTranscription, isGuest } from '../../utils/permissions';

// server 応答が持つが types.ts に無いフィールドの local 拡張:
// - stamp: type='stamp' の展開済みスタンプ (file_path / label)
// - reactions[].me: 自分がリアクション済みか
// - tags[].id: message_tags 応答は id を必ず返す (types.ts では optional)
/** 音声の添付を持つか (#379: 連続編集モーダルへ回す判定) */
function hasAudioAttachment(media: MediaItem[] | undefined | null): boolean {
  return Array.isArray(media) && media.some((m) => m?.mime_type?.startsWith('audio/'));
}

type ReactionWithMe = Reaction & { me?: boolean };
type BubbleMessage = Omit<Message, 'reactions'> & {
  reactions?: ReactionWithMe[];
  stamp?: { file_path: string; label?: string | null } | null;
};

interface MessageBubbleProps {
  message: BubbleMessage;
  isOwn: boolean;
  searchKeyword?: string | null;
}

function MessageBubble({ message, isOwn, searchKeyword }: MessageBubbleProps) {
  const { roomId } = useParams() as { roomId: string };
  const { setReplyTo, setPendingAgentMessage } = useMessageStore();
  const { currentRoom, members } = useRoomStore();
  // ★ 送り手が機械なら、部屋の設定によらず文字起こしを直せる (2026-10-24 小野さん判断、docs/02)
  const senderIsBot = members.some((m) => m.user_id === message.sender_id && !!m.is_bot);
  const { assistantUserId, assistantName } = useAgentStore();
  const isGuestUser = useAuthStore((s) => isGuest(s.user));   // ★ ゲストは他の人の音声を直せない (設定がオンでも・機械の音声でも。本体と同じ、L と 2026-10-27)
  // ★ 「エージェントに送る」で送った音声は文字起こしを畳む (2026-10-24 小野さん判断)。真偽だけを取り出すので、ほかの便が増えても描き直さない
  const sentToAgent = useMessageStore((s) => isSentToAgent(message, s.messages, assistantName));
  // ★ 文字の便から送ったときも畳む (2026-12-08 小野さん判断)。送った便に元の文がそのまま入っているときだけ。押すと広がる
  const textSentToAgent = useMessageStore((s) => isTextSentToAgent(message, s.messages, assistantName));
  const [agentFoldOpen, setAgentFoldOpen] = useState(false);
  // #338 Phase 1: アシスタントが当該ルームの member の時だけ「エージェントに送る」を出す
  const assistantInRoom = !!assistantUserId && !!assistantName
    && members.some(m => m.user_id === assistantUserId);
  const [viewerState, setViewerState] = useState<{ images: MediaItem[]; index: number } | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
    onReaction: (emoji: string) => void;
  } | null>(null);
  const [showTagModal, setShowTagModal] = useState(false);
  const [showTodoMenu, setShowTodoMenu] = useState(false);
  const [showForwardModal, setShowForwardModal] = useState(false);
  const [selectTextValue, setSelectTextValue] = useState<string | null>(null);
  const { tags, refreshTags } = useMessageTags(message.id, message.tags);
  const [isEditingMessage, setIsEditingMessage] = useState(false);
  // ★ 12-12 フォームの問いの「✎ 開く」(utils/formSource): 添付音声のある投稿だけ、その秒から連続編集を開く
  const [editSeekSec, setEditSeekSec] = useState<number | null>(null);
  const hasAudio = hasAudioAttachment(message.media);
  // ★ 改善ループ 163: 直せない人には開かず投稿へ動かすだけ (音声の吹き出しと同じ判断。本体は 403 で守っている)
  const canEditAudio = canEditTranscription({ isOwn, isGuest: isGuestUser, allowMemberEdit: !!currentRoom?.allow_member_transcription_edit, senderIsBot });
  useEffect(() => {
    if (!hasAudio) return;
    return onOpenSource(message.id, (at) => {
      if (!canEditAudio) { window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: message.id } })); return; }
      setEditSeekSec(at); setIsEditingMessage(true);
    });
  }, [message.id, hasAudio, canEditAudio]);
  const [showEditHistory, setShowEditHistory] = useState(false);
  const [editHistory, setEditHistory] = useState<MessageEditEntry[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [textExpanded, setTextExpanded] = useState(false);
  const TEXT_COLLAPSE_LENGTH = 300;
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mdPreview = localStorage.getItem('mdPreview') !== 'off';

  // メンション/検索ハイライトは utils/highlight に集約 (renderMentions)
  const processMentions = (children: ReactNode): ReactNode => {
    if (!children) return children;
    return Array.isArray(children)
      ? children.map((child, i) => (typeof child === 'string' ? renderMentions(child, { keyPrefix: `${i}_` }) : child))
      : typeof children === 'string' ? processMentions([children]) : children;
  };

  const highlightText = (text: string): ReactNode =>
    renderMentions(text, { searchKeyword, markClassName: 'search-highlight' });

  const handleImageClick = (images: MediaItem[], index: number) => {
    setViewerState({ images, index });
  };

  const renderMedia = () => {
    if (!message.media || message.media.length === 0) return null;
    return (
      <ImageGrid media={message.media} onImageClick={handleImageClick} />
    );
  };

  // #155-personal: 読み上げ対象テキスト取得（text/voice 以外は null）
  const getTtsText = (): string | null => {
    if (message.is_deleted) return null;
    if (message.type === 'text') return message.content || null;
    if (message.type === 'voice') {
      const t = message.transcription;
      return t ? (t.formatted_text || t.raw_text || null) : null;
    }
    return null;
  };

  const renderReply = () => {
    if (!message.reply_to_message) return null;
    const replyId = message.reply_to_message.id;
    // ★ 自分の音声から「エージェントに送る」で作った便は、引用の箱を出さず 1 行だけ (2026-10-24 小野さん判断)。押すと元の音声へ
    if (isAgentSendFromOwnVoice(message, assistantName)) {
      return (
        <button
          type="button"
          className="bubble-reply-from-voice"
          onClick={(e) => {
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: replyId } }));
          }}
        >
          🎤 音声から
        </button>
      );
    }
    // ★ 自分の文字の便から送った便も同じ (2026-12-08)。同じ文が引用の箱と本文で 2 回見えるため
    if (isAgentSendFromOwnText(message, assistantName)) {
      return (
        <button
          type="button"
          className="bubble-reply-from-voice"
          onClick={(e) => {
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: replyId } }));
          }}
        >
          ↑ 自分のメッセージから
        </button>
      );
    }
    return (
      <div
        className="bubble-reply"
        onClick={(e) => {
          e.stopPropagation();
          window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: replyId } }));
        }}
      >
        <span className="bubble-reply-sender">{message.reply_to_message.sender_display_name}</span>
        <span className="bubble-reply-content">{quoteText(message.reply_to_message)}</span>
      </div>
    );
  };

  // #166 Forward: 転送元の表示
  const renderForwardHeader = () => {
    if (!message.forwarded_from) return null;
    const fm = message.forwarded_from_message;
    if (!fm) {
      // 元メッセージが削除されている場合
      return (
        <div className="bubble-forward-header">
          <span className="bubble-forward-label">📤 転送メッセージ</span>
          <span className="bubble-forward-deleted">（元メッセージは削除されました）</span>
        </div>
      );
    }
    return (
      <div className="bubble-forward-header">
        <span className="bubble-forward-label">📤 {fm.room_name} より転送</span>
        <span className="bubble-forward-sender">{fm.sender_display_name}</span>
      </div>
    );
  };

  // Context menu
  const showContextMenu = (x: number, y: number) => {
    const { items, onReaction } = buildContextMenuItems({
      message, isOwn, roomId, currentRoom, senderIsBot, isGuest: isGuestUser,
      onEdit: () => setIsEditingMessage(true),
      onShowEditHistory: async () => {
        try {
          const data = await api.getMessageEdits(roomId, message.id);
          setEditHistory(data.edits);
          setShowEditHistory(true);
        } catch (err) { console.error(err); notifyFailure('編集履歴の読み込み', err); }
      },
      onReply: () => setReplyTo(message),
      onShowTagModal: () => setShowTagModal(true),
      onShowTodoMenu: () => setShowTodoMenu(true),
      onForward: () => setShowForwardModal(true),
      onSelectText: (t: string) => setSelectTextValue(t),
      assistantInRoom,
      // 宛先(アシスタント/cc-*)の決定は MessageInput 側（admin は picker）。ここは対象を渡すだけ。
      onSendToAgent: () => setPendingAgentMessage(message),
    });
    setContextMenu({ x, y, items, onReaction });
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    // ★ #700 吹き出しの中の直しの入力欄ではブラウザのメニュー (貼り付けなど) のまま (docs/tealus_voice_ui_wireframe.md §7.1 約束 6)
    if (isInsideInlineEditor(e.target)) return;
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isInsideInlineEditor(e.target)) return;   // ★ #700 §7.1 約束 6
    longPressTimer.current = setTimeout(() => {
      const touch = e.touches[0];
      showContextMenu(touch.clientX, touch.clientY);
    }, LONG_PRESS_TIMEOUT);
  };

  const handleTouchEnd = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  const handleTouchMove = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  // ★ system メッセージは中央に小さく出す (2026-10-02)。吹き出し・アイコン・長押しのメニューは出さない
  if (message.type === 'system' && !message.is_deleted) return <SystemMessage message={message} />;

  if (message.is_deleted) {
    return (
      <div className={`bubble-row ${isOwn ? 'own' : ''}`}>
        <div className="bubble deleted">メッセージが削除されました</div>
      </div>
    );
  }

  const hasMedia = message.media && message.media.length > 0;
  // #336 form: schema パース成功なら FormBubble、失敗なら content を markdown fallback 表示
  const formSchema = message.type === 'form' ? parseForm(message.content) : null;
  const hasText = message.content && message.content.trim() && message.type !== 'stamp' && !formSchema;
  const isStamp = message.type === 'stamp';
  const isStampDeleted = isStamp && !message.stamp;
  const ttsText = getTtsText();

  return (
    <div className={`bubble-row ${isOwn ? 'own' : ''}`}>
      {!isOwn && (
        <div className="bubble-sender-info">
          {message.sender_avatar_url ? (
            <img src={`/media/${message.sender_avatar_url}`} alt="" className="bubble-avatar" />
          ) : (
            <span className="bubble-avatar-placeholder">{message.sender_display_name?.charAt(0)}</span>
          )}
          <span className="bubble-sender-name">{message.sender_display_name}</span>
        </div>
      )}
      {currentRoom?.is_announcement && message.is_published && (
        <div className="bubble-published"><Megaphone size={12} /> 公開中</div>
      )}
      <div className="bubble-content-row">
        {isOwn && (
          <div className="bubble-meta-left">
            {(message.read_count ?? 0) > 0 && (
              <span className="bubble-read">既読{message.read_count}</span>
            )}
            <span className="bubble-time">{formatClockTime(message.created_at)}</span>
            {ttsText && <TtsButton text={ttsText} roomId={roomId} />}
          </div>
        )}
        <div
          className={`bubble ${isOwn ? 'own' : 'other'} ${hasMedia && !hasText ? 'media-only' : ''} ${isStamp && !isStampDeleted ? 'stamp-only' : ''} ${expanded ? 'expanded' : ''}`}
          onDoubleClick={(e) => { if (!isInsideInlineEditor(e.target)) setExpanded(prev => !prev); }}   /* ★ #700 入力欄の中のダブルクリックは語を選ぶだけ */
          onContextMenu={handleContextMenu}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchMove={handleTouchMove}
        >
          {renderForwardHeader()}
          {/* ★ ループ 36 返信のスタンプにも引用元を出す (以前はスタンプだけ外していた) */}
          {message.type !== 'voice' && renderReply()}
          {isStampDeleted ? (
            <p className="bubble-text stamp-deleted">このスタンプは削除されました</p>
          ) : isStamp ? (
            <img src={`/media/${message.stamp!.file_path}`} alt={message.stamp!.label ?? undefined} className="bubble-stamp" />
          ) : (
            <>
              {hasText && (() => {
                const content = message.content as string;
                const isLong = content && content.length > TEXT_COLLAPSE_LENGTH;
                const showFull = textExpanded || !isLong;
                const displayContent = showFull ? content : content.slice(0, TEXT_COLLAPSE_LENGTH) + '…';
                // ★ エージェントに送った文字の便は 1 行に畳む (検索で開いているときは、当たった語を隠さない)
                if (textSentToAgent && !agentFoldOpen && !searchKeyword) {
                  return (
                    <button type="button" className="bubble-agent-folded" onClick={(e) => { e.stopPropagation(); setAgentFoldOpen(true); }}>
                      ▸ エージェントに送ったメッセージ
                    </button>
                  );
                }
                return (
                  <>
                    {mdPreview ? (
                      <div className={`bubble-text bubble-markdown md-body ${!showFull ? 'collapsed' : ''}`}>
                        <Markdown remarkPlugins={MARKDOWN_PLUGINS} components={{
                          p: ({ children }) => <p>{processMentions(children)}</p>,
                          li: ({ children, className }) => <li className={className}>{processMentions(children)}</li>,
                        }}>{displayContent}</Markdown>
                        {message.is_edited && <span className="bubble-edited"> (編集済み)</span>}
                      </div>
                    ) : (
                      <p className={`bubble-text ${!showFull ? 'collapsed' : ''}`}>{highlightText(displayContent)}{message.is_edited && <span className="bubble-edited"> (編集済み)</span>}</p>
                    )}
                    {isLong && (
                      <button className="bubble-more-btn" onClick={(e) => { e.stopPropagation(); setTextExpanded(!textExpanded); }}>
                        {textExpanded ? '閉じる' : 'もっとみる'}
                      </button>
                    )}
                  </>
                );
              })()}
              {message.type === 'voice' && <VoiceBubble message={message} media={message.media} transcription={message.transcription} isOwn={isOwn} canEditTranscription={canEditTranscription({ isOwn, isGuest: isGuestUser, allowMemberEdit: !!currentRoom?.allow_member_transcription_edit, senderIsBot })} sentToAgent={sentToAgent} replyMessage={message.reply_to_message} searchKeyword={searchKeyword} />}
              {formSchema && (
                <FormBubble
                  message={message}
                  schema={formSchema}
                  roomId={roomId}
                  expanded={expanded}
                  onToggleExpand={() => setExpanded((prev) => !prev)}
                />
              )}
              {message.type !== 'voice' && renderMedia()}
            </>
          )}
          {message.link_preview && <LinkPreview preview={message.link_preview} />}
        </div>
        {!isOwn && (
          <div className="bubble-meta-right">
            <span className="bubble-time">{formatClockTime(message.created_at)}</span>
            {ttsText && <TtsButton text={ttsText} roomId={roomId} />}
          </div>
        )}
      </div>

      {tags.length > 0 && (
        <div className={`bubble-tags ${isOwn ? 'own' : ''}`}>
          {tags.map(tag => (
            tag.is_todo ? (
              <span
                key={tag.id}
                className={`bubble-tag todo ${tag.is_done ? 'done' : ''}`}
                onClick={async (e) => {
                  e.stopPropagation();
                  const newDone = !tag.is_done;
                  try {
                    await api.updateMessageTag(message.id, tag.id, { is_done: newDone });
                    await refreshTags();
                  } catch (err) { console.error(err); notifyFailure('TODO の切り替え', err); }
                }}
              >
                {tag.is_done ? '☑' : '☐'} {tag.name}
              </span>
            ) : (
              <span key={tag.id} className="bubble-tag">#{tag.name}</span>
            )
          ))}
        </div>
      )}

      {message.reactions && message.reactions.length > 0 && (
        <div className={`bubble-reactions ${isOwn ? 'own' : ''}`}>
          {message.reactions.map(r => (
            <span key={r.emoji} className={`reaction-badge ${r.me ? 'me' : ''}`}>
              {r.emoji}{r.count > 1 ? r.count : ''}
            </span>
          ))}
        </div>
      )}

      {contextMenu && (
        <ContextMenu
          items={contextMenu.items}
          position={{ x: contextMenu.x, y: contextMenu.y }}
          onClose={() => setContextMenu(null)}
          onReaction={(emoji) => { contextMenu.onReaction(emoji); setContextMenu(null); }}
        />
      )}

      {/* ★ #379: 音声添付があるものは連続編集モーダル (前/次つき) を使う。
          連続編集の実装を 2 つ持たないため、音声メッセージ用のものに注入して共用する。
          添付が無い場合は従来どおり素のテキスト編集。 */}
      {isEditingMessage && (hasAudioAttachment(message.media) ? (
        <VoiceEditModal
          messageId={message.id}
          title="メッセージを編集"
          selectItems={(msgs, uid, room) => editableAudioAttachmentMessages(msgs, uid, room?.message_edit_policy)}
          textOf={(m) => m?.content || ''}
          save={async (id, text) => { await api.editMessage(roomId, id, text); }}
          // ★ 再生バーと音声 ID の組。裏の吹き出しと別の ID で動かす (audioAttachmentEditor.tsx、2026-10-15)
          {...audioAttachmentEditorProps}
          initialSeekSec={editSeekSec}
          onClose={() => { setIsEditingMessage(false); setEditSeekSec(null); }}
        />
      ) : (
        <MessageEditModal
          initialText={message.content || ''}
          media={message.media}
          onClose={() => setIsEditingMessage(false)}
          onConfirm={async (text) => {
            // ★ 失敗はモーダルが受けて中に出す (改善ループ 12 回目)。ここで握りつぶさない
            await api.editMessage(roomId, message.id, text);
            setIsEditingMessage(false);
          }}
        />
      ))}

      {showEditHistory && (
        <EditHistoryModal
          editHistory={editHistory}
          currentContent={message.content ?? ''}
          originalFallback={message.content ?? null}
          onClose={() => setShowEditHistory(false)}
        />
      )}

      {viewerState && (
        <ImageViewer
          images={viewerState.images}
          initialIndex={viewerState.index}
          onClose={() => setViewerState(null)}
        />
      )}

      {showForwardModal && (
        <ForwardModal
          message={message}
          onClose={() => setShowForwardModal(false)}
        />
      )}
      {selectTextValue !== null && (
        <TextSelectModal
          text={selectTextValue}
          onClose={() => setSelectTextValue(null)}
        />
      )}
      {showTagModal && (
        <TagModal
          messageId={message.id}
          onClose={() => setShowTagModal(false)}
          onTagsChanged={refreshTags}
        />
      )}
      {showTodoMenu && (
        <TodoMenu
          messageId={message.id}
          roomId={roomId}
          onClose={() => setShowTodoMenu(false)}
          onTagsChanged={refreshTags}
        />
      )}
    </div>
  );
}

export default MessageBubble;
