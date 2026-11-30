import { useEffect, useRef } from 'react';
import type { Message } from '../types';
import { scrollIntoContainer } from '../utils/scrollWithin';
import { isAudioHeld } from '../utils/audioExclusive';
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
    let wakeLock: WakeLockSentinel | null = null;
    let wanted = false;
    let requesting = false;

    const acquireWakeLock = async () => {
      wanted = true;
      if (!('wakeLock' in navigator) || wakeLock || requesting) return;
      requesting = true;
      try {
        const lock = await navigator.wakeLock.request('screen');
        if (!wanted) { lock.release().catch(() => {}); return; }   // 待っている間に離すと言われた
        wakeLock = lock;
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      } catch { /* Wake Lock not supported or failed */ } finally { requesting = false; }
    };

    const releaseWakeLock = () => {
      wanted = false;
      if (wakeLock) { const l = wakeLock; wakeLock = null; l.release().catch(() => {}); }
    };

    const handleVoiceEnded = (e: Event) => {
      const endedId = (e as CustomEvent<{ messageId: string }>).detail.messageId;
      const voiceMessages = messagesRef.current.filter(m => m.type === 'voice');
      const currentIdx = voiceMessages.findIndex(m => m.id === endedId);
      if (currentIdx >= 0 && currentIdx < voiceMessages.length - 1) {
        const nextMsg = voiceMessages[currentIdx + 1];
        acquireWakeLock();
        window.dispatchEvent(new CustomEvent('voice:play', { detail: { messageId: nextMsg.id } }));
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

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && wanted && wakeLock === null) acquireWakeLock();
    };

    const handleVoiceStarted = () => { acquireWakeLock(); };

    // ★ 改善ループ 146: 部屋を移って作り直したとき、通話・会話モードが掴んでいる・読み上げが鳴っているなら取り直す
    //   (それらは部屋を移っても続くが voice:started を出し直さないので、次に何か鳴るまで点灯なしになっていた)
    if (isAudioHeld() || useTtsStore.getState().isPlaying) acquireWakeLock();

    window.addEventListener('voice:ended', handleVoiceEnded);
    window.addEventListener('voice:started', handleVoiceStarted);
    window.addEventListener('voice:stop-continuous', handleStopContinuous);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('voice:ended', handleVoiceEnded);
      window.removeEventListener('voice:started', handleVoiceStarted);
      window.removeEventListener('voice:stop-continuous', handleStopContinuous);
      document.removeEventListener('visibilitychange', handleVisibility);
      releaseWakeLock();
    };
    // ★ 改善ループ 145: 部屋が変わったら作り直す (パソコンの 2 列の画面では ChatRoom が作り直されず、前の部屋の点灯が持ち越された)
  }, [roomId]);
}
