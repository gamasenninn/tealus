import { useState, useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../../services/api';
import { getSocket } from '../../services/socket';
import { ArrowLeft } from 'lucide-react';
import './StampGenerator.css';

/** できあがりの知らせを待つ上限。これを過ぎたら「生成中」をやめて、一覧で確かめるよう案内する */
const STAMP_GIVE_UP_MS = 5 * 60 * 1000;

const DEFAULT_LABELS = [
  '了解です', 'おはよう', 'OK!', 'おやすみ',
  'ごめんね', 'ありがとう', 'いいね！', '了解！',
  'うるうる', 'がんばります', 'ちらっ', 'ありがとうございました',
  'おつかれさま', 'ねむい', 'えっ!?', 'カンパーイ！',
];

/** socket 'stamp:generated' payload (生成完了通知) */
interface StampGenerateResult {
  pack: { name: string };
  count: number;
  stamps: Array<{ filePath: string; label?: string | null }>;
}

interface StampGeneratorProps {
  onClose: () => void;
}

function StampGenerator({ onClose }: StampGeneratorProps) {
  const { roomId } = useParams();
  const [prompt, setPrompt] = useState('');
  const [name, setName] = useState('');
  const [labels, setLabels] = useState<string[]>([...DEFAULT_LABELS]);
  const [showLabels, setShowLabels] = useState(false);
  const [generating, setGeneratingState] = useState(false);
  // ★ 改善ループ 155: 続けて 2 回押すと生成が 2 回走った (画像の生成は費用がかかる)。state は次の描き直しまで変わらないので ref でも見る。
  //   できあがりの知らせ (socket) が届かないと「生成中...」のまま戻らなかったので、時間切れも置く
  const generatingRef = useRef(false);
  const giveUpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setGenerating = (on: boolean) => {
    generatingRef.current = on;
    setGeneratingState(on);
    if (giveUpTimer.current) { clearTimeout(giveUpTimer.current); giveUpTimer.current = null; }
    if (on) {
      giveUpTimer.current = setTimeout(() => {
        generatingRef.current = false;
        setGeneratingState(false);
        setError('時間がかかっています。できあがっているかもしれないので、スタンプの一覧を開き直して確かめてください。');
      }, STAMP_GIVE_UP_MS);
    }
  };
  useEffect(() => () => { if (giveUpTimer.current) clearTimeout(giveUpTimer.current); }, []);
  const [result, setResult] = useState<StampGenerateResult | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const socket = getSocket();
    if (!socket) return;

    const handleGenerated = (data: StampGenerateResult) => {
      setGenerating(false);
      setResult(data);
    };

    const handleError = (data: { error?: string }) => {
      setGenerating(false);
      setError(data.error || 'スタンプ生成に失敗しました');
    };

    socket.on('stamp:generated', handleGenerated);
    socket.on('stamp:error', handleError);

    return () => {
      socket.off('stamp:generated', handleGenerated);
      socket.off('stamp:error', handleError);
    };
  }, []);

  const updateLabel = (index: number, value: string) => {
    const newLabels = [...labels];
    newLabels[index] = value;
    setLabels(newLabels);
  };

  const handleGenerate = async () => {
    if (!prompt.trim() || generating || generatingRef.current) return;
    const activeLabels = labels.filter(l => l.trim());
    if (activeLabels.length < 2) {
      setError('ラベルは最低2つ必要です');
      return;
    }

    setGenerating(true);
    setError('');
    try {
      await api.generateStampPack(prompt.trim(), (name.trim() || undefined) as string, roomId, activeLabels);
    } catch (err) {
      setGenerating(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (result) {
    return (
      <div className="stamp-generator">
        <div className="stamp-generator-header">
          <span>スタンプ作成完了</span>
          <button className="stamp-picker-close" onClick={onClose}>✕</button>
        </div>
        <div className="stamp-generator-result">
          <p className="stamp-generator-success">
            {result.pack.name} — {result.count}枚のスタンプが作成されました！
          </p>
          <div className="stamp-generator-preview">
            {result.stamps.map((s, i) => (
              <img key={i} src={`/media/${s.filePath}`} alt={s.label ?? undefined} />
            ))}
          </div>
          <button className="stamp-generator-done" onClick={onClose}>
            使ってみる
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="stamp-generator">
      <div className="stamp-generator-header">
        <button className="stamp-picker-close" onClick={onClose}><ArrowLeft size={20} /></button>
        <span>AIでスタンプを作成</span>
      </div>
      <div className="stamp-generator-form">
        <label>どんなスタンプを作りたいですか？</label>
        <textarea
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          placeholder="例：柴犬が仕事してるスタンプ"
          rows={3}
          disabled={generating}
        />
        <label>パック名（省略可）</label>
        <input
          type="text"
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder="例：はたらく柴犬"
          disabled={generating}
        />

        <div className="stamp-labels-toggle" onClick={() => setShowLabels(!showLabels)}>
          {showLabels ? '▼' : '▶'} ラベルをカスタマイズ（{labels.filter(l => l.trim()).length}枚）
        </div>

        {showLabels && (
          <div className="stamp-labels-grid">
            {labels.map((label, i) => (
              <input
                key={i}
                type="text"
                value={label}
                onChange={e => updateLabel(i, e.target.value)}
                placeholder={`(空欄でスキップ)`}
                disabled={generating}
                className="stamp-label-input"
              />
            ))}
          </div>
        )}

        {error && <div className="stamp-generator-error">{error}</div>}
        {generating && (
          <div className="stamp-generator-progress">
            <div className="stamp-generator-spinner" />
            <span>AIがスタンプを生成中...</span>
          </div>
        )}
        <button
          className="stamp-generator-btn"
          onClick={handleGenerate}
          disabled={!prompt.trim() || generating}
        >
          {generating ? '生成中...' : 'スタンプを生成'}
        </button>
      </div>
    </div>
  );
}

export default StampGenerator;
