import { useState, useRef, useEffect, useCallback } from 'react';
import { createWakeLockHolder } from '../../utils/wakeLock';
import './VoiceRecorder.css';
import { getSharedAudioContext } from '../../services/audioContext';

interface VoiceRecorderProps {
  stream: MediaStream;
  onSend: (blob: Blob, mimeType: string) => void;
  onCancel: () => void;
  isTransceiverActive?: boolean;
}

function VoiceRecorder({ stream, onSend, onCancel, isTransceiverActive }: VoiceRecorderProps) {
  const [duration, setDuration] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  // Initialize on mount, cleanup on unmount
  useEffect(() => {
    if (!stream) return;

    // Clean previous state if any
    chunksRef.current = [];


    // Audio context for level meter
    // ★ #562 画面で 1 つの AudioContext (MessageInput がマイクのタップ直後に unlockAudio() 済み)。iPhone で止まったままにしない
    const audioCtx = getSharedAudioContext()!;
    audioCtxRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);

    // MediaRecorder — prefer mp4 for Safari/iPhone compatibility
    const mimeType = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg']
      .find(t => MediaRecorder.isTypeSupported(t)) || '';
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    recorderRef.current = recorder;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        chunksRef.current.push(e.data);
      }
    };

    // No timeslice — collect all data at stop() for better Safari compatibility
    recorder.start();

    // 録音の間は画面を消さない。持ち方は utils/wakeLock (リファクタリングループ 6: 長い録音で裏へ回ると点灯なしのままだった・
    // 取れる前に外れると取れた点灯を離さなかった)。★ 始められたあとで取る (前で投げると片づけが登録されず、見張りが残る)
    const wakeLock = createWakeLockHolder();
    wakeLock.acquire();

    // Timer
    const timer = setInterval(() => setDuration(d => d + 1), 1000);
    timerRef.current = timer;

    // Level meter
    let running = true;
    const updateLevel = () => {
      if (!running) return;
      const data = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteFrequencyData(data);
      const max = Math.max(...data);
      setAudioLevel(Math.min(max / 128, 1));
      animFrameRef.current = requestAnimationFrame(updateLevel);
    };
    updateLevel();

    return () => {
      running = false;
      clearInterval(timer);
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (recorder.state !== 'inactive') {
        recorder.onstop = () => {};
        recorder.stop();
      }
      source.disconnect();   // ★ #562 共有なので close しない
      wakeLock.dispose();
      recorderRef.current = null;
      // ★ 外れたらマイクも止める (改善ループ 64)。部屋を移って入力欄が作り直されると、送る・やめるを通らずに外れ、
      //   マイク使用中の表示が残っていた。送る・やめるの道で既に止めていても、2 回止めて害は無い
      stream.getTracks().forEach((t) => t.stop());
    };
  }, [stream]);

  const handleSend = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;

    // Stop timer and animation immediately
    if (timerRef.current) clearInterval(timerRef.current);
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);

    recorder.onstop = () => {
      const type = recorder.mimeType || 'audio/webm';
      const blob = new Blob(chunksRef.current, { type });
      stream.getTracks().forEach(t => t.stop());
      recorderRef.current = null;
      onSend(blob, type);
    };
    recorder.stop();
  }, [onSend]);

  const handleCancel = useCallback(() => {
    stream.getTracks().forEach(t => t.stop());
    recorderRef.current = null;
    onCancel();
  }, [stream, onCancel]);

  const formatTime = (s: number) => {
    const min = Math.floor(s / 60);
    const sec = s % 60;
    return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  };

  const bars = Array.from({ length: 20 }, (_, i) => {
    const h = Math.max(4, audioLevel * 50 * (0.3 + Math.random() * 0.7));
    return <div key={i} className="voice-bar" style={{ height: `${h}px` }} />;
  });

  return (
    <div className="voice-recorder-overlay">
      <div className="voice-recorder" onClick={(e) => e.stopPropagation()}>
        <div className="voice-recorder-status">
          <span className="voice-recorder-dot" />
          録音中...
        </div>
        <div className="voice-recorder-bars">{bars}</div>
        {isTransceiverActive && (
          <div className="transceiver-live">🔴 リアルタイム送信中</div>
        )}
        <div className="voice-recorder-time">{formatTime(duration)}</div>
        <div className="voice-recorder-actions">
          <button className="voice-cancel-btn" onClick={handleCancel}>キャンセル</button>
          <button className="voice-send-btn" onClick={handleSend}>送信</button>
        </div>
      </div>
    </div>
  );
}

export default VoiceRecorder;
