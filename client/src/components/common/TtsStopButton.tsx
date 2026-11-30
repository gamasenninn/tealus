/**
 * TTS auto-play 停止 button (#243)
 *
 * AI 回答の音声応答 (aivis-cloud / browser TTS 両方) を任意停止する floating button。
 * useTtsStore の isPlaying を購読、再生中だけ表示。
 * Click で stopCurrentTts() (aivis-cloud) + cancel() (browser TTS) を両方呼ぶ。
 */
import { useTtsStore } from '../../stores/ttsStore';
import { stopCurrentTts } from '../../services/ttsAudioPlayer';
import { cancel as cancelBrowserTts } from '../../services/browserTts';
import { isAudioHeld, notifyAudioStopped } from '../../utils/audioExclusive';
import { VolumeX } from 'lucide-react';
import './TtsStopButton.css';

function TtsStopButton() {
  const isPlaying = useTtsStore((s) => s.isPlaying);
  if (!isPlaying) return null;

  const handleStop = () => {
    stopCurrentTts();
    cancelBrowserTts();
    // ★ 改善ループ 143: 手で止めたら画面の点灯も離す (読み終わりでは 142 で離していたが、止めるボタンの道に無かった)。
    //   止める処理そのもの (stopCurrentTts) は「他の音が始まった」ときにも呼ばれ、そこで離すと相手の点灯を消すので、離すのはボタンの側だけ
    if (!isAudioHeld()) notifyAudioStopped();
  };

  return (
    <button
      className="tts-stop-button"
      onClick={handleStop}
      title="AI 音声応答を停止"
      aria-label="AI 音声応答を停止"
    >
      <VolumeX size={20} />
      <span className="tts-stop-label">音声を止める</span>
    </button>
  );
}

export default TtsStopButton;
