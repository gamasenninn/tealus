import { useState, useRef, useEffect, memo } from 'react';
import type { ReactNode } from 'react';
import { api } from '../../services/api';
import { renderKeywordHighlight } from '../../utils/highlight';
import { formatDuration } from '../../utils/format';
import { useConfirm, notify, notifyFailure } from '../../stores/confirmStore';
import VoiceEditModal from './VoiceEditModal';
import VoiceHistoryModal from './VoiceHistoryModal';
import type { VoiceHistoryEntry } from './VoiceHistoryModal';
import type { MediaItem, Message, QuotedMessage, Transcription } from '../../types';
import { isAudioHeld, notifyAudioStopped } from '../../utils/audioExclusive';
import { quoteText } from '../../utils/replyQuote';
import './VoiceBubble.css';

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
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isEditing, setIsEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<VoiceHistoryEntry[]>([]);
  const [isRetranscribing, setIsRetranscribing] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const confirm = useConfirm();

  // Listen for edit/history/play trigger
  useEffect(() => {
    const editHandler = (e: Event) => {
      if ((e as CustomEvent<{ messageId: string }>).detail.messageId === message.id) handleStartEdit();
    };
    const historyHandler = (e: Event) => {
      if ((e as CustomEvent<{ messageId: string }>).detail.messageId === message.id) handleShowHistory();
    };
    const playHandler = (e: Event) => {
      if ((e as CustomEvent<{ messageId: string }>).detail.messageId === message.id) {
        const audio = audioRef.current;
        // ★ 改善ループ 140: 連続再生の 2 本目以降も「始めた」を知らせる (知らせないと読み上げ・添付音声と重なった)
        if (audio) { window.dispatchEvent(new CustomEvent('voice:started', { detail: { messageId: message.id } })); audio.play()?.catch(handlePlayFailed); setIsPlaying(true); }
      }
    };
    window.addEventListener('voice:edit', editHandler);
    window.addEventListener('voice:history', historyHandler);
    window.addEventListener('voice:play', playHandler);
    return () => {
      window.removeEventListener('voice:edit', editHandler);
      window.removeEventListener('voice:history', historyHandler);
      window.removeEventListener('voice:play', playHandler);
    };
  }, [message.id, transcription]);

  // 音声レベル設定を反映
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = (parseInt(localStorage.getItem('voiceVolume') || '80')) / 100;
    }
  }, []);

  // 他の音声が再生開始したら自分を停止
  useEffect(() => {
    const handleOtherPlay = (e: Event) => {
      if ((e as CustomEvent<{ messageId: string }>).detail.messageId !== message.id && isPlaying) {
        audioRef.current?.pause();
        setIsPlaying(false);
        setProgress(0);
      }
    };
    window.addEventListener('voice:started', handleOtherPlay);
    return () => window.removeEventListener('voice:started', handleOtherPlay);
  }, [message.id, isPlaying]);

  // ★ 改善ループ 146: 点灯を離すのは、通話・会話モード・録音が音を掴んでいないときだけ (読み上げの道と同じ守り)
  const releaseScreen = () => { if (!isAudioHeld()) notifyAudioStopped(); };

  const handlePlayPause = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.pause();
      releaseScreen();
    } else {
      // 他の再生を止めてから自分を再生
      window.dispatchEvent(new CustomEvent('voice:started', { detail: { messageId: message.id } }));
      audio.volume = (parseInt(localStorage.getItem('voiceVolume') || '80')) / 100;
      // ★ 断られたら (iPhone の自動再生の制限など) 再生中の見た目を戻す (2026-10-29 改善ループ 22 回目。以前は鳴らないまま「再生中」)
      audio.play()?.catch(handlePlayFailed);
    }
    setIsPlaying(!isPlaying);
  };

  const handleTimeUpdate = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isFinite(audio.duration) && audio.duration > 0) {
      setDuration(audio.duration);
      setProgress((audio.currentTime / audio.duration) * 100);
    }
  };

  const handleLoadedMetadata = () => {
    const audio = audioRef.current;
    if (audio && isFinite(audio.duration)) setDuration(audio.duration);
  };

  const handleDurationChange = () => {
    const audio = audioRef.current;
    if (audio && isFinite(audio.duration)) setDuration(audio.duration);
  };

  const handleEnded = () => {
    setIsPlaying(false);
    setProgress(0);
    if (localStorage.getItem('voiceContinuousPlay') === 'true') {
      window.dispatchEvent(new CustomEvent('voice:ended', { detail: { messageId: message.id } }));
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

  const handleSeek = (e: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !audio.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    audio.currentTime = (x / rect.width) * audio.duration;
  };


  const handleStartEdit = () => {
    setIsEditing(true);
  };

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
      notify('再文字起こしに失敗しました: ' + (err instanceof Error ? err.message : '原因不明'));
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
    <div className="voice-bubble">
      <audio
        ref={audioRef}
        src={`/media/${filePath}`}
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
        onDurationChange={handleDurationChange}
        onEnded={handleEnded}
        onError={() => { if (isPlaying) handlePlayFailed(); }}
        preload="metadata"
      />
      <button className="voice-play-btn" onClick={handlePlayPause}>
        {isPlaying ? '⏸' : '▶'}
      </button>
      <div className="voice-progress-area" onClick={handleSeek}>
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
          {transcription.status === 'done' && sentToAgent && !foldOpen && (
            <button type="button" className="voice-trans-folded" onClick={() => setFoldOpen(true)}>
              ▸ エージェントに送った文字起こし
            </button>
          )}
          {transcription.status === 'done' && (!sentToAgent || foldOpen) && (
            <>
              {/* ★ #583 本文が空の done (無音の録音で Gemini も OpenAI も空) を白紙にしない */}
              {displayText?.trim()
                ? <span className="voice-trans-text">{highlightText(displayText)}</span>
                : <span className="voice-trans-status">🔇 聞き取れませんでした</span>}
              {canEditTranscription && (
                <div className="voice-trans-actions">
                  <button className="voice-edit-btn" onClick={handleStartEdit}>編集</button>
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
          {transcription.status === 'error' && (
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
          onClose={() => setIsEditing(false)}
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
