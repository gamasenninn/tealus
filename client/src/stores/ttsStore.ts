/**
 * TTS 再生状態 store (#243)
 *
 * AI 回答音声 (auto-play) の停止トグル用。
 * - playTtsSrc (aivis-cloud) と speakAuto (Web Speech API browser TTS) の両方が
 *   再生開始時に setPlaying(true)、終了時に setPlaying(false)
 * - TtsStopButton component が isPlaying を購読、再生中だけ表示
 * - button click で stopCurrentTts() (両 path 兼用) を呼ぶ
 */
import { create } from 'zustand';

interface TtsState {
  /** 読み上げがある (鳴っている・一時停止中のどちらも)。浮いているボタンはこれで出す */
  isPlaying: boolean;
  /** ★ タスク 171: 一時停止中か。isPlaying が false になれば必ず false に戻る */
  paused: boolean;
  setPlaying: (v: boolean) => void;
  setPaused: (v: boolean) => void;
}

export const useTtsStore = create<TtsState>()((set) => ({
  isPlaying: false,
  paused: false,
  // 始まり・終わりのどちらでも一時停止の印は消す (新しい読み上げ・読み終わり・止めた)
  setPlaying: (v) => set({ isPlaying: !!v, paused: false }),
  setPaused: (v) => set({ paused: !!v }),
}));
