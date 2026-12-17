import { useEffect, useRef } from 'react';
import { createWakeLockHolder } from '../utils/wakeLock';
import type { Message } from '../types';
import { scrollIntoContainer } from '../utils/scrollWithin';
import { isAudioHeld, notifyVoiceMessage, onVoiceMessage, VOICE_ENDED, VOICE_PLAY, VOICE_STARTED, VOICE_STOP_CONTINUOUS } from '../utils/audioExclusive';
import { useTtsStore } from '../stores/ttsStore';

/**
 * 音声連続再生 + Wake Lock管理
 * voice:ended → 次の音声メッセージを自動再生
 * voice:started → Wake Lock取得
 * voice:stop-continuous → Wake Lock解放
 *
 * ★ 改善ループ 144: 点灯の持ち主は部屋にいる間ずっと 1 つ (effect は部屋に入ったとき 1 回だけ張る)。
 *   以前は依存が [messages] で、新着・「既読 N」の更新・文字起こしの更新で配列が作り直されるたびに後片付けで離し、
 *   鳴っている途中に画面が消えた。投稿の一覧は ref で最新を読む
 * ★ 取りに行っている間 (request は非同期) に「離す」が来たら、取れたあとで離す (以前は空振りして点いたまま残った)
 * ★ 画面を隠すとブラウザが点灯を外すので、戻ったとき、まだ要るなら取り直す
 */
export function useVoiceContinuousPlay(messages: Message[], roomId?: string): void {
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  useEffect(() => {
    // 点灯の持ち方 (取りに行く間の「離す」・裏から戻ったときの取り直し) は utils/wakeLock の 1 か所 (リファクタリングループ 6)
    const holder = createWakeLockHolder();
    const acquireWakeLock = holder.acquire;
    const releaseWakeLock = holder.release;

    const handleVoiceEnded = (endedId: string) => {
      const voiceMessages = messagesRef.current.filter(m => m.type === 'voice');
      const currentIdx = voiceMessages.findIndex(m => m.id === endedId);
      if (currentIdx >= 0 && currentIdx < voiceMessages.length - 1) {
        const nextMsg = voiceMessages[currentIdx + 1];
        acquireWakeLock();
        notifyVoiceMessage(VOICE_PLAY, nextMsg.id);
        setTimeout(() => {
          const el = document.querySelector(`[data-msg-id="${nextMsg.id}"]`);
          if (el) scrollIntoContainer(el, { block: 'center', behavior: 'smooth' });   // ★ メッセージ欄の中だけ動かす
        }, 100);
      } else if (!isAudioHeld()) {
        // ★ 改善ループ 147: 通話・会話モードが掴んでいる間は、連続再生の最後でも離さない (146 は合図を出す側だけを守っていた)
        releaseWakeLock();
      }
    };

    const handleStopContinuous = () => { releaseWakeLock(); };

    const handleVoiceStarted = () => { acquireWakeLock(); };

    // ★ 改善ループ 146: 部屋を移って作り直したとき、通話・会話モードが掴んでいる・読み上げが鳴っているなら取り直す
    //   (それらは部屋を移っても続くが voice:started を出し直さないので、次に何か鳴るまで点灯なしになっていた)
    if (isAudioHeld() || (useTtsStore.getState().isPlaying && !useTtsStore.getState().paused)) acquireWakeLock();   // ★ タスク 171: 一時停止中は点灯しない

    const offEnded = onVoiceMessage(VOICE_ENDED, handleVoiceEnded);
    window.addEventListener(VOICE_STARTED, handleVoiceStarted);
    window.addEventListener(VOICE_STOP_CONTINUOUS, handleStopContinuous);
    return () => {
      offEnded();
      window.removeEventListener(VOICE_STARTED, handleVoiceStarted);
      window.removeEventListener(VOICE_STOP_CONTINUOUS, handleStopContinuous);
      holder.dispose();
    };
    // ★ 改善ループ 145: 部屋が変わったら作り直す (パソコンの 2 列の画面では ChatRoom が作り直されず、前の部屋の点灯が持ち越された)
  }, [roomId]);
}
