/**
 * 音声の進み具合 — 長さ・今の位置・割合と、押した所へ飛ぶ・前後へ飛ぶ (リファクタリングループ 47、12-01)。
 * ★ 吹き出し (VoiceBubble) と手直しの窓 (VoiceEditModal) が同じ処理を写しで持っていた。
 *   鳴らす・止める (合図・画面の点灯) は 2 つで違うので、ここには入れない
 * ★ 長さが分からない (webm は最初 Infinity) うちは写さない
 */
import { useState, useCallback } from 'react';
import type React from 'react';

export function useAudioProgress(audioRef: React.RefObject<HTMLAudioElement | null>) {
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);

  const onTimeUpdate = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !isFinite(audio.duration) || audio.duration <= 0) return;
    setDuration(audio.duration);
    setCurrentTime(audio.currentTime);
    setProgress((audio.currentTime / audio.duration) * 100);
  }, [audioRef]);

  const onDuration = useCallback(() => {
    const audio = audioRef.current;
    if (audio && isFinite(audio.duration)) setDuration(audio.duration);
  }, [audioRef]);

  /** 再生バーを押した所へ飛ぶ */
  const seekToClick = useCallback((e: React.MouseEvent<HTMLElement>) => {
    const audio = audioRef.current;
    // ★ ループ 48: 長さがまだ分からない (Infinity) うちは飛ばない。以前は有限でない位置を入れて TypeError になった
    if (!audio || !isFinite(audio.duration) || audio.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    audio.currentTime = ((e.clientX - rect.left) / rect.width) * audio.duration;
  }, [audioRef]);

  /** 前後へ飛ぶ (0 と長さの間に収める) */
  const seekBy = useCallback((by: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const dur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
    audio.currentTime = Math.min(Math.max(audio.currentTime + by, 0), dur);
    onTimeUpdate();
  }, [audioRef, onTimeUpdate]);

  /** 頭に戻す (聞き終わった・ほかの音に止められた)。長さは残す。別の音声に替えるときは { duration: true } で長さも消す */
  const reset = useCallback((opts?: { duration?: boolean }) => {
    setProgress(0);
    setCurrentTime(0);
    if (opts?.duration) setDuration(0);
  }, []);

  return {
    progress, duration, currentTime,
    audioHandlers: { onTimeUpdate, onLoadedMetadata: onDuration, onDurationChange: onDuration },
    seekToClick, seekBy, reset,
  };
}
