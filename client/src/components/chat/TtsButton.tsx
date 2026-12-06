import { useRef, memo } from 'react';
import { Volume2 } from 'lucide-react';
import { api } from '../../services/api';
import { notify } from '../../stores/confirmStore';
import { withReason } from '../../utils/errorText';
import * as browserTts from '../../services/browserTts';
import { getConfig } from '../../services/clientConfig';
import { playTtsSrc, stopCurrentTts as stopTtsPlayback, isCurrentTts, ttsGeneration } from '../../services/ttsAudioPlayer';
import { isAudioHeld, releaseScreenIfFree } from '../../utils/audioExclusive';
import { unlockAudio } from '../../services/audioContext';

// ★ #664 「いま鳴っている音」は ttsAudioPlayer の 1 つだけを見る (以前はここにも写しがあった)。
//   同時再生は 1 つ・最後に押したものが優先、は playTtsSrc が前の再生を後片付けしてから鳴らすことで守られる

interface TtsButtonProps {
  text: string;
  roomId: string;
}

/**
 * メッセージの読み上げボタン（個人再生）。
 * #184: TTS_PROVIDER で動作を分岐。
 *  - 'browser'     : Web Speech API で各端末ローカル再生
 *  - 'aivis-cloud' : 既存の REST API → WAV blob → <audio>
 *  - 'none'        : ボタン自体を非表示
 */
function TtsButton({ text, roomId }: TtsButtonProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const busyRef = useRef(false);
  const provider = getConfig().tts_provider;

  // none provider: ボタン非表示
  if (provider === 'none') return null;

  const handleClick = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!text || busyRef.current) return;
    unlockAudio();   // ★ #562 タップの中で (合成を待つ前に) 動かし始める。iPhone で音量ブーストの経路が無音にならないように

    if (provider === 'browser') {
      // 既に何か発話中なら停止 (トグル off)。何も再生されていなければ新規発話。
      //
      // 旧実装は cancel + speakNow を毎回呼んでいたため、再タップで停止せず
      // 「最初から再発話」になっていた (コメントは「停止トグル」と書いてあったが
      // 実装が伴っていなかった)。aivis-cloud 経路は currentTtsAudio の参照で
      // 自分のボタンが再生中かを判定してトグルしていたので挙動が分岐していた。
      //
      // 本実装では Web Speech API の global state (speechSynthesis.speaking /
      // pending) を直接見て判定する。Web Speech API は一度に 1 つの utterance
      // しか再生しないため、global で済む。
      if (typeof window !== 'undefined' && window.speechSynthesis &&
          (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
        browserTts.cancel();
        releaseScreenIfFree();   // ★ 改善ループ 144: 手で止めたら点灯も離す (143 は aivis の道だけだった)
        return;
      }
      browserTts.speakNow(text);
      return;
    }

    // 'aivis-cloud' (既存ロジック)
    // 同じボタン再タップ → トグル停止
    if (audioRef.current && isCurrentTts(audioRef.current) && !audioRef.current.paused) {
      // ★ 読み上げの側で止める (2026-10-29 改善ループ 24 回目)。自前の stop は pause だけで、つないだ部品・blob URL・
      //   停止ボタンが次の読み上げまで残った。後片付けで onEnded が呼ばれ、audioRef も空になる
      stopTtsPlayback();
      audioRef.current = null;
      releaseScreenIfFree();   // ★ 改善ループ 143: 手で止めたら画面の点灯も離す (TtsStopButton と同じ)
      return;
    }

    busyRef.current = true;
    const gen = ttsGeneration();
    const heldAtPress = isAudioHeld();
    try {
      const blob = await api.synthesizeTts(text, roomId);
      // ★ 改善ループ 141: 合成を待つ間に止められた・録音や通話が「押したあとに」始まったら鳴らさない。
      //   ★ 142: 押した時点で掴まれていた (通話中・会話モード中に自分で押した) なら、手で押したものなので今までどおり鳴らす
      if (gen !== ttsGeneration() || (!heldAtPress && isAudioHeld())) return;
      const url = URL.createObjectURL(blob);
      // Web Audio API 経由で再生 (TTS_VOLUME_BOOST > 1.0 の boost が効く)
      const audio = playTtsSrc(url, {
        onEnded: () => {
          URL.revokeObjectURL(url);
          audioRef.current = null;
        },
        onError: () => {
          URL.revokeObjectURL(url);
          audioRef.current = null;
        },
      });
      audioRef.current = audio;
    } catch (err) {
      console.error('TTS error:', err);
      notify(withReason('読み上げに失敗しました', err));   // 理由が無いとき「: 」で切れていた (改善ループ 153)
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <button
      type="button"
      className="bubble-tts-btn"
      onClick={handleClick}
      onMouseDown={(e) => e.preventDefault()}
      onTouchStart={(e) => e.stopPropagation()}
      title="読み上げ"
    >
      <Volume2 size={14} />
    </button>
  );
}

export default memo(TtsButton);
