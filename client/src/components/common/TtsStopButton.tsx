/**
 * TTS auto-play 停止 button (#243) + 一時停止 / 続き (タスク 171、12-17)
 *
 * AI 回答の音声応答 (aivis-cloud / openai / browser TTS) を任意で止める・一時停止する floating button。
 * useTtsStore の isPlaying を購読、読み上げがある間 (一時停止中も) だけ表示。
 * ★ マルチトークの各パネルは別のページ (iframe) なので、このボタンもパネルごとに出て、パネルごとに効く。
 *   A のパネルで一時停止 → B を聞く → A で「続き」(小野さん 12-17 22:35)
 */
import { useTtsStore } from '../../stores/ttsStore';
import { stopCurrentTts, pauseCurrentTts, resumeCurrentTts } from '../../services/ttsAudioPlayer';
import { cancel as cancelBrowserTts, pause as pauseBrowserTts, resume as resumeBrowserTts } from '../../services/browserTts';
import { releaseScreenIfFree } from '../../utils/audioExclusive';
import { VolumeX, Pause, Play } from 'lucide-react';
import './TtsStopButton.css';

function TtsStopButton() {
  const isPlaying = useTtsStore((s) => s.isPlaying);
  const paused = useTtsStore((s) => s.paused);
  if (!isPlaying) return null;

  const handleStop = () => {
    stopCurrentTts();
    cancelBrowserTts();
    // ★ 改善ループ 143: 手で止めたら画面の点灯も離す (読み終わりでは 142 で離していたが、止めるボタンの道に無かった)。
    //   止める処理そのもの (stopCurrentTts) は「他の音が始まった」ときにも呼ばれ、そこで離すと相手の点灯を消すので、離すのはボタンの側だけ
    releaseScreenIfFree();
  };

  const handlePauseResume = () => {
    if (paused) {
      // 続き: 開始の合図を出し直すので、画面の点灯は合図の受け手が取り直す
      if (!resumeCurrentTts()) resumeBrowserTts();
      return;
    }
    // 一時停止: 止めるボタンと同じく、手で止めたら点灯を離す
    if (pauseCurrentTts() || pauseBrowserTts()) releaseScreenIfFree();
  };

  return (
    <div className="tts-stop-bar">
      <button
        className="tts-stop-button tts-pause-button"
        onClick={handlePauseResume}
        title={paused ? '読み上げの続き' : '読み上げを一時停止'}
        aria-label={paused ? '読み上げの続き' : '読み上げを一時停止'}
      >
        {paused ? <Play size={20} /> : <Pause size={20} />}
        <span className="tts-stop-label">{paused ? '続き' : '一時停止'}</span>
      </button>
      <button
        className="tts-stop-button"
        onClick={handleStop}
        title="AI 音声応答を停止"
        aria-label="AI 音声応答を停止"
      >
        <VolumeX size={20} />
        <span className="tts-stop-label">止める</span>
      </button>
    </div>
  );
}

export default TtsStopButton;
