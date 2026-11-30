/**
 * ブラウザ標準 TTS（Web Speech API）ラッパー
 *
 * #184 で導入。`TTS_PROVIDER=browser` 時の発声を担う。
 * Aivis Cloud + mediasoup と異なり、各端末ローカルで合成するため
 * mediasoup や API key 不要。
 */

import { TTS_VOLUME_BOOST } from '../constants/ui';
import { notifyAudioStarted, notifyAudioStopped, subscribeAudioStarted, isAudioHeld } from '../utils/audioExclusive';
import { useTtsStore } from '../stores/ttsStore';

let currentUtterance: SpeechSynthesisUtterance | null = null;
let cachedJaVoice: SpeechSynthesisVoice | null = null;

function pickJaVoice(): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return null;
  // ja-JP が最優先、それ以外の ja* で fallback、最後に空でなければ先頭
  return (
    voices.find((v) => v.lang === 'ja-JP') ||
    voices.find((v) => v.lang && v.lang.startsWith('ja')) ||
    voices[0] ||
    null
  );
}

// voiceschanged は一部ブラウザで初回 getVoices() が空配列を返す問題に対応
if (typeof window !== 'undefined' && window.speechSynthesis) {
  window.speechSynthesis.onvoiceschanged = () => {
    cachedJaVoice = pickJaVoice();
  };
  cachedJaVoice = pickJaVoice();
}

// ★ 改善ループ 140: ブラウザ読み上げも「同時に 1 つだけ」の合図に入る (音声メッセージ・会話モードと重なっていた)
const SELF_ID = 'tts-browser';
let unsubscribeOther: (() => void) | null = null;

function speakInternal(text: string): void {
  if (!text || typeof window === 'undefined' || !window.speechSynthesis) return;
  cancel();
  notifyAudioStarted(SELF_ID);
  if (!unsubscribeOther) unsubscribeOther = subscribeAudioStarted(SELF_ID, () => cancel());
  const u = new SpeechSynthesisUtterance(text);
  const voice = cachedJaVoice || pickJaVoice();
  if (voice) u.voice = voice;
  u.lang = 'ja-JP';
  u.rate = 1.0;
  u.pitch = 1.0;
  const volPct = parseInt(localStorage.getItem('voiceVolume') || '80', 10);
  u.volume = Math.max(0, Math.min(1, (volPct / 100) * TTS_VOLUME_BOOST));
  currentUtterance = u;
  // #243: store 連動で stop button visibility を制御
  useTtsStore.getState().setPlaying(true);
  u.onend = () => {
    if (currentUtterance === u) {
      currentUtterance = null;
      useTtsStore.getState().setPlaying(false);
      // ★ 改善ループ 141: 読み終わったら画面を点けたままにする指定を離す。142: 会話モード・通話が掴んでいる間は離さない (その人たちの点灯)
      if (!isAudioHeld()) notifyAudioStopped();
    }
  };
  u.onerror = () => {
    if (currentUtterance === u) {
      currentUtterance = null;
      useTtsStore.getState().setPlaying(false);
      // ★ 改善ループ 145: 鳴らせなかったときも点灯を離す。cancel() (止めた・他の音が始まった) は currentUtterance を先に空にするので、ここは通らない
      if (!isAudioHeld()) notifyAudioStopped();
    }
  };
  window.speechSynthesis.speak(u);
}

/**
 * 自動読み上げ用（ttsReadAloud フラグ ON 時のみ発声）
 */
export function speakAuto(text: string): void {
  if (localStorage.getItem('ttsReadAloud') !== 'on') return;
  speakInternal(text);
}

/**
 * 個人ボタン用（ttsReadAloud フラグ無視で常に発声）
 */
export function speakNow(text: string): void {
  speakInternal(text);
}

/**
 * 現在再生中の発声をキャンセル
 */
export function cancel(): void {
  if (typeof window === 'undefined' || !window.speechSynthesis) return;
  if (currentUtterance) {
    try { window.speechSynthesis.cancel(); } catch {}
    currentUtterance = null;
    useTtsStore.getState().setPlaying(false);
  }
}

export function isSupported(): boolean {
  return typeof window !== 'undefined' && !!window.speechSynthesis;
}
