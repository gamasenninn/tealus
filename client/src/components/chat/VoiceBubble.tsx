import { useState, useRef, useEffect, memo } from 'react';
import type { ReactNode } from 'react';
import { api } from '../../services/api';
import { renderKeywordHighlight } from '../../utils/highlight';
import { formatDuration } from '../../utils/format';
import { useConfirm, notify, notifyFailure } from '../../stores/confirmStore';
import VoiceEditModal from './VoiceEditModal';
import { onOpenSource } from '../../utils/formSource';
import VoiceHistoryModal from './VoiceHistoryModal';
import type { VoiceHistoryEntry } from './VoiceHistoryModal';
import type { MediaItem, Message, QuotedMessage, Transcription } from '../../types';
import { releaseScreenIfFree, notifyAudioStarted, subscribeAudioStarted, notifyVoiceMessage, onVoiceMessage, VOICE_ENDED, VOICE_PLAY, VOICE_EDIT, VOICE_HISTORY } from '../../utils/audioExclusive';
import { quoteText } from '../../utils/replyQuote';
import './VoiceBubble.css';
import { withReason } from '../../utils/errorText';
import { readVoiceVolume } from '../../utils/voiceVolume';
import { useAudioProgress } from '../../hooks/useAudioProgress';
import InlineTranscriptEditor from './InlineTranscriptEditor';
import { useInlineEditStore } from '../../stores/inlineEditStore';
import { inlineEditEnabled } from '../../utils/inlineEdit';

// types.ts の Transcription.status には中間状態 'transcribing' / 'formatting' が
// 無いため local に widen する (socket 'voice:status' が届ける値)。
type VoiceTranscription = Omit<Transcription, 'status'> & {
  status: Transcription['status'] | 'transcribing' | 'formatting';
};

interface VoiceBubbleProps {
  message: Message;
  media?: MediaItem[];
  transcription?: VoiceTranscription | null;
  isOwn: boolean;
  canEditTranscription?: boolean;
  replyMessage?: QuotedMessage | null;
  searchKeyword?: string | null;
  /** ★ 「エージェントに送る」で送った音声 (2026-10-24 小野さん判断)。文字起こしを 1 行に畳む */
  sentToAgent?: boolean;
}

function VoiceBubble({ message, media, transcription, isOwn, canEditTranscription, replyMessage, searchKeyword, sentToAgent }: VoiceBubbleProps) {
  // ★ 送った文字の便と同じ文が 2 回並ばないよう畳む。再生ボタンは残し、押せば広がる
  const [foldOpen, setFoldOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  // ★ 12-12 フォームの問いの「✎ 開く」から来たときの秒 (utils/formSource)
  const [editSeekSec, setEditSeekSec] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<VoiceHistoryEntry[]>([]);
  const [isRetranscribing, setIsRetranscribing] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // ★ リファクタリングループ 47: 進み具合は手直しの窓と共通 (hooks/useAudioProgress)
  const { progress, duration, audioHandlers, seekToClick, seekBy, reset: resetProgress } = useAudioProgress(audioRef);
  const confirm = useConfirm();
  // ★ #700 吹き出しの中で直している便か (状態は置き場に、docs/tealus_voice_ui_wireframe.md §7.1 約束 2)
  const roomId = message.room_id;
  const inlineHere = useInlineEditStore((s) => s.drafts[roomId]?.id === message.id);
  // ★ キーは吹き出しの外枠 (入力欄・再生ボタンを含む) で受け、入力欄の読み分けへ渡す (§7.1 約束 2.1)
  const inlineKeyRef = useRef<((e: React.KeyboardEvent<HTMLElement>) => void) | null>(null);

  // Listen for edit/history/play trigger
  useEffect(() => {
    // 合図の名前と受け方は utils/audioExclusive (リファクタリングループ 33)
    const offs = [
      onVoiceMessage(VOICE_EDIT, (id) => { if (id === message.id) handleStartEdit(); }),
      onVoiceMessage(VOICE_HISTORY, (id) => { if (id === message.id) handleShowHistory(); }),
      // ★ 改善ループ 163: 直せない人 (お客様・部屋の設定) には編集画面を開かず、投稿へ動かすだけ (本体は 403 で守っている)
      onOpenSource(message.id, (at) => {
        if (!canEditTranscription) { window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: message.id } })); return; }
        setEditSeekSec(at); void handleStartEdit(at);
      }),
      onVoiceMessage(VOICE_PLAY, (id) => {
        if (id !== message.id) return;
        const audio = audioRef.current;
        // ★ 改善ループ 140: 連続再生の 2 本目以降も「始めた」を知らせる (知らせないと読み上げ・添付音声と重なった)
        if (audio) { notifyAudioStarted(message.id); audio.play()?.catch(handlePlayFailed); setIsPlaying(true); }
      }),
    ];
    return () => { offs.forEach((off) => off()); };
  }, [message.id, transcription, canEditTranscription]);

  // 音声レベル設定を反映
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = readVoiceVolume();
    }
  }, []);

  // 他の音声が再生開始したら自分を停止
  useEffect(() => {
    if (!isPlaying) return;
    return subscribeAudioStarted(message.id, () => {
      audioRef.current?.pause();
      setIsPlaying(false);
      resetProgress();
    });
  }, [message.id, isPlaying, resetProgress]);

  // ★ 改善ループ 146: 点灯を離すのは、通話・会話モード・録音が音を掴んでいないときだけ (読み上げの道と同じ守り)
  const releaseScreen = () => { releaseScreenIfFree(); };

  const handlePlayPause = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.pause();
      releaseScreen();
    } else {
      // 他の再生を止めてから自分を再生
      notifyAudioStarted(message.id);
      audio.volume = readVoiceVolume();
      // ★ 断られたら (iPhone の自動再生の制限など) 再生中の見た目を戻す (2026-10-29 改善ループ 22 回目。以前は鳴らないまま「再生中」)
      audio.play()?.catch(handlePlayFailed);
    }
    setIsPlaying(!isPlaying);
  };

  const handleEnded = () => {
    setIsPlaying(false);
    resetProgress();
    // ★ #700 直している便は、聞き終わっても連続再生の合図を出さない (窓と同じ。出すと次の便が勝手に鳴る)
    if (localStorage.getItem('voiceContinuousPlay') === 'true' && !inlineHere) {
      notifyVoiceMessage(VOICE_ENDED, message.id);
    } else {
      // ★ 改善ループ 145: 連続再生が OFF (既定) なら、聞き終わったら点灯を離す。以前は合図が出ず、
      //   144 で点灯の持ち主を部屋にいる間 1 つにしてから、部屋を出るまで点いたままになった
      releaseScreen();
    }
  };
  // ★ 改善ループ 145: 鳴らせなかった (自動再生の制限・読み込みの失敗) ときも点灯を離す。「始めた」は先に知らせている
  // ★ 146: AbortError は「鳴らす前に止められた」(すぐ別の音を押した・読み上げが始まった)。そのときの点灯は相手のものなので離さない
  const handlePlayFailed = (err?: unknown) => {
    setIsPlaying(false);
    if ((err as { name?: string } | undefined)?.name === 'AbortError') return;
    releaseScreen();
  };

  const handleStartEdit = async (atSec: number | null = null) => {
    // ★ #700 PC で設定が ON なら吹き出しの中で直す。入口 3 つ (編集・メニュー・✎ 開く) ともここを通る (§7.1)
    if (!inlineEditEnabled()) { setIsEditing(true); return; }
    const store = useInlineEditStore.getState();
    const before = store.drafts[roomId];
    if (await store.open(roomId, message.id, transcription?.formatted_text || transcription?.raw_text || '')) {
      setEditSeekSec(null);
      if (atSec !== null) setTimeout(() => { if (audioRef.current) audioRef.current.currentTime = atSec; }, 0);
      return;
    }
    setEditSeekSec(null);
    // ★ 直していた別の便を保存できなかった (画面に無いことがある)。新しい便は開かず、その便へ移れるようにする (§7.1 約束 5)
    const ok = await confirm({
      body: '直していた別の音声メッセージを保存できませんでした。その便へ移って保存し直すか、文を元に戻してください。',
      okLabel: 'その便へ移る',
    });
    if (ok && before) window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: before.id } }));
  };

  // ★ #700 ほかの人の直し・再文字起こしで文が替わったら置き場に知らせる (打っていなければ入れ替わる、§7.1 約束 7)
  const currentText = transcription?.formatted_text || transcription?.raw_text || '';
  useEffect(() => {
    if (inlineHere && transcription?.status === 'done') useInlineEditStore.getState().upstream(roomId, message.id, currentText);
  }, [inlineHere, currentText, transcription?.status, roomId, message.id]);

  const handleInlineToggle = () => handlePlayPause();

  const handleShowHistory = async () => {
    try {
      const data = await api.getTranscriptionHistory(message.id);
      setHistory(data.history);
      setShowHistory(true);
    } catch (err) {
      console.error('History error:', err);
      notifyFailure('履歴の読み込み', err);
    }
  };

  // #216: 再文字起こし
  const handleRetranscribe = async () => {
    const ok = await confirm({
      body: '再文字起こしを実行します。少し時間がかかります。',
      okLabel: '実行',
    });
    if (!ok) return;

    setIsRetranscribing(true);
    try {
      await api.retranscribeVoiceMessage(message.id);
      // status は Socket.IO の voice:status / voice:transcription event で更新されるので、
      // ここでは何もしない (transcription は親から再受信)
    } catch (err) {
      console.error('Retranscribe error:', err);
      notify(withReason('再文字起こしに失敗しました', err));
    } finally {
      setIsRetranscribing(false);
    }
  };

  const filePath = media?.[0]?.file_path;
  if (!filePath) return null;

  const displayText = transcription?.formatted_text || transcription?.raw_text;

  const highlightText = (text: string | null | undefined): ReactNode =>
    renderKeywordHighlight(text, searchKeyword, { markClassName: 'search-highlight' });

  return (
    <div className="voice-bubble" onKeyDown={inlineHere && !showHistory ? (e) => {
      // ★ 吹き出しの中の窓 (履歴など) から来たキーは渡さない (裏の入力欄を動かさない)
      if ((e.target as HTMLElement).closest?.('.modal-overlay')) return;
      inlineKeyRef.current?.(e);
    } : undefined}>
      <audio
        ref={audioRef}
        src={`/media/${filePath}`}
        {...audioHandlers}
        onEnded={handleEnded}
        onError={() => { if (isPlaying) handlePlayFailed(); }}
        preload="metadata"
      />
      <button className="voice-play-btn" onClick={handlePlayPause}>
        {isPlaying ? '⏸' : '▶'}
      </button>
      <div className="voice-progress-area" onClick={seekToClick}>
        <div className="voice-progress-track">
          <div className="voice-progress-fill" style={{ width: `${progress}%` }} />
        </div>
        <span className="voice-duration">{formatDuration(duration)}</span>
      </div>

      {replyMessage && (
        <div
          className="bubble-reply"
          style={{ flexBasis: '100%' }}
          onClick={(e) => {
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: replyMessage.id } }));
          }}
        >
          <span className="bubble-reply-sender">{replyMessage.sender_display_name}</span>
          <span className="bubble-reply-content">{quoteText(replyMessage)}</span>
        </div>
      )}

      {transcription && (
        <div className="voice-transcription">
          {transcription.status === 'pending' && <span className="voice-trans-status">⏳ 処理中...</span>}
          {transcription.status === 'transcribing' && <span className="voice-trans-status">⏳ 文字起こし中...</span>}
          {transcription.status === 'formatting' && <span className="voice-trans-status">⏳ AIが文章を整えています...</span>}
          {/* ★ #700 直している間に文字起こしがやり直しになった: 打った文は置き場に残し、済みになったら入力欄を開き直す (§7.1 約束 5) */}
          {inlineHere && transcription.status !== 'done' && transcription.status !== 'error' && (
            <span className="inline-edit-note">文字起こしをやり直しています。終わったら直しに戻ります</span>
          )}
          {inlineHere && transcription.status === 'error' && (
            <span className="inline-edit-note">文字起こしのやり直しに失敗しました。直していた文はそのまま残しています</span>
          )}
          {inlineHere && (transcription.status === 'done' || transcription.status === 'error') && (
            <InlineTranscriptEditor roomId={roomId} messageId={message.id} onToggle={handleInlineToggle} onSeekBy={seekBy} keyHandlerRef={inlineKeyRef} />
          )}
          {!inlineHere && transcription.status === 'done' && sentToAgent && !foldOpen && (
            <button type="button" className="voice-trans-folded" onClick={() => setFoldOpen(true)}>
              ▸ エージェントに送った文字起こし
            </button>
          )}
          {!inlineHere && transcription.status === 'done' && (!sentToAgent || foldOpen) && (
            <>
              {/* ★ #583 本文が空の done (無音の録音で Gemini も OpenAI も空) を白紙にしない */}
              {displayText?.trim()
                ? <span className="voice-trans-text">{highlightText(displayText)}</span>
                : <span className="voice-trans-status">🔇 聞き取れませんでした</span>}
              {canEditTranscription && (
                <div className="voice-trans-actions">
                  <button className="voice-edit-btn" onClick={() => { void handleStartEdit(); }}>編集</button>
                  <button className="voice-retranscribe-btn" onClick={handleRetranscribe} disabled={isRetranscribing}>
                    {isRetranscribing ? '再実行中...' : '再文字起こし'}
                  </button>
                  {(transcription.version ?? 0) > 1 && (
                    <button className="voice-history-btn" onClick={handleShowHistory}>履歴</button>
                  )}
                </div>
              )}
            </>
          )}
          {/* ★ #700 直している間は「再文字起こし」を出さない (押すと元の文が消える)。履歴は開いてよい (§7.1 約束 7) */}
          {inlineHere && transcription.status === 'done' && (transcription.version ?? 0) > 1 && (
            <div className="voice-trans-actions">
              <button className="voice-history-btn" onClick={handleShowHistory}>履歴</button>
            </div>
          )}
          {!inlineHere && transcription.status === 'error' && (
            <>
              <span className="voice-trans-error">⚠ 文字起こしできませんでした</span>
              {canEditTranscription && (
                <div className="voice-trans-actions">
                  <button className="voice-retranscribe-btn" onClick={handleRetranscribe} disabled={isRetranscribing}>
                    {isRetranscribing ? '再実行中...' : '再文字起こし'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {isEditing && (
        <VoiceEditModal
          messageId={message.id}
          initialSeekSec={editSeekSec}
          onClose={() => { setIsEditing(false); setEditSeekSec(null); }}
        />
      )}

      {showHistory && (
        <VoiceHistoryModal
          history={history}
          onClose={() => setShowHistory(false)}
        />
      )}
    </div>
  );
}

// MessageBubble の state 変化（textExpanded, contextMenu 等）での
// 不要な再レンダーを防止。message 関連の実質的な変化でのみ re-render。
export default memo(VoiceBubble, (prev, next) => {
  return (
    prev.message.id === next.message.id &&
    prev.message.is_edited === next.message.is_edited &&
    prev.transcription?.formatted_text === next.transcription?.formatted_text &&
    prev.transcription?.raw_text === next.transcription?.raw_text &&
    prev.transcription?.status === next.transcription?.status &&
    prev.transcription?.version === next.transcription?.version &&
    prev.isOwn === next.isOwn &&
    prev.canEditTranscription === next.canEditTranscription &&
    prev.sentToAgent === next.sentToAgent &&
    prev.searchKeyword === next.searchKeyword &&
    prev.replyMessage?.id === next.replyMessage?.id &&
    // ★ #501 引用の写しが消された・直されたら描き直す (id だけだと古い中身が残る)
    prev.replyMessage?.content === next.replyMessage?.content &&
    prev.replyMessage?.is_deleted === next.replyMessage?.is_deleted &&
    JSON.stringify(prev.media) === JSON.stringify(next.media)
  );
});
