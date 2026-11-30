/**
 * 音声の音量 (プロフィールで決める。音声メッセージ・読み上げ・トランシーバーに効く) の読み方。
 *
 * ★ リファクタリングループ 23 (12-01): 7 か所で localStorage を読み直していて、範囲に収めるのは 3 か所だけだった。
 *   収める側も NaN は通した (Math.min(1, NaN) は NaN)。保存値が壊れていると audio.volume = NaN で再生が投げた。
 */
export const VOICE_VOLUME_KEY = 'voiceVolume';
const DEFAULT_PERCENT = 80;

/** 0〜100 の整数。無い・壊れている・読めないときは 80 */
export function readVoiceVolumePercent(): number {
  let raw: string | null = null;
  try { raw = localStorage.getItem(VOICE_VOLUME_KEY); } catch { raw = null; }
  const n = parseInt(raw ?? '', 10);
  if (!Number.isFinite(n)) return DEFAULT_PERCENT;
  return Math.max(0, Math.min(100, n));
}

/** audio.volume にそのまま入れられる 0〜1 */
export function readVoiceVolume(): number {
  return readVoiceVolumePercent() / 100;
}

/** プロフィールのつまみから保存する。保存できない環境 (プライベートブラウズなど) でも投げない */
export function writeVoiceVolumePercent(pct: number): void {
  try { localStorage.setItem(VOICE_VOLUME_KEY, String(pct)); } catch { /* 保存できなくても、その場の音量は効く */ }
}
