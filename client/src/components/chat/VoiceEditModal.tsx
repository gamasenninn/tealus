import { useState, useRef, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';
import type { RoomMember } from '../../types';
import { api } from '../../services/api';
import TranscriptSeekBar from '../media/TranscriptSeekBar';
import { useMessageStore } from '../../stores/messageStore';
import { useRoomStore } from '../../stores/roomStore';
import { useAuthStore } from '../../stores/authStore';
import { voiceNav, navFor, transcriptionText } from '../../utils/voiceNav';
import type { Message, Room } from '../../types';
import { notifyAudioStarted, subscribeAudioStarted, requestAudioSeek, requestAudioToggle, releaseScreenIfFree } from '../../utils/audioExclusive';
import { formatDuration } from '../../utils/format';
import { voiceEditKeyAction } from '../../utils/voiceEditKeys';
import { applyAddress } from '../../utils/voiceAddress';
import { isGuest as isGuestRole } from '../../utils/permissions';

interface VoiceEditModalProps {
  messageId: string;
  onClose: () => void;
  /**
   * #379 注入点 (すべて省略可 = 従来の音声メッセージ用の挙動)。
   *
   * ★ 添付音声つきメッセージからも同じモーダルを使うために開けた口。連続編集の実装を
   *   2 つ持たないための形で、**省略時の経路は 1 行も変わらない**。
   */
  /** 対象一覧の選び方 (省略時: 編集可能な voice)。★ store の購読はモーダル側に閉じる */
  selectItems?: (messages: Message[], userId: string, room: Room | null) => Message[];
  textOf?: (m: Message | null) => string;              // 本文の取り出し
  save?: (id: string, text: string) => Promise<void>;  // 保存
  renderPlayer?: (m: Message) => ReactNode;            // 再生バー
  /** ★ 時刻タグのシーク先 (media id)。返せない経路 (音声メッセージ) は省略してよい */
  audioIdOf?: (m: Message) => string | null;
  title?: string;
}

/**
 * 文字起こし編集 modal — 連続編集対応 (前/次で隣の音声へ移動、戻るで閉じる)。
 *
 * モーダルを開いたまま、ルームの編集可能な音声メッセージ (status=done) を
 * 前/次 で送りながら連続編集できる。未保存の編集は移動/閉じる時に自動保存する。
 * 音声プレイヤー (#248) は対象切替時に reset。ナビ判定は utils/voiceNav に分離。
 *
 * ★ #379: 添付音声つきメッセージ (通話履歴等) からも使えるよう、一覧 / 本文 / 保存 /
 *   再生バー の 4 か所を注入できる。**省略時は従来どおり**。
 */
/** #604 PC (マウスとキーボードの端末) か。タッチの端末では入力欄へ自動でフォーカスしない */
function isDesktopPointer(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

const NO_MEMBERS: RoomMember[] = [];

function VoiceEditModal({
  messageId, onClose, selectItems, textOf, save, renderPlayer, audioIdOf, title = '文字起こしを編集',
}: VoiceEditModalProps) {
  const messages = useMessageStore((s) => s.messages);
  const currentRoom = useRoomStore((s) => s.currentRoom);
  const userId = useAuthStore((s) => s.user?.id);
  const isGuest = useAuthStore((s) => isGuestRole(s.user));   // ★ ゲストは他の人の音声へ移らない (本体と同じ、2026-10-29)
  const allowMemberEdit = !!currentRoom?.allow_member_transcription_edit;
  // ★ 機械が送った音声は設定によらず直せる (2026-10-24、前/次の行き先にも入れる)
  const members = useRoomStore((s) => s.members) ?? NO_MEMBERS;
  const botIds = useMemo(() => new Set(members.filter((m) => m.is_bot).map((m) => m.user_id)), [members]);

  const [currentId, setCurrentId] = useState(messageId);
  const [editText, setEditText] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // ★ 宛名の候補 (2026-10-16 利用者判断)。無線の手直しの 6 割強は冒頭の宛名で、宛名は現場の呼び名なので
  //   候補は部屋で人が直した版から本体が数える。音声メッセージの経路だけ (注入された経路 #379 の
  //   通話履歴などは版の持ち方が違う)。★ 取れなくても編集は続けられる (候補を出さないだけ)
  const [addressCandidates, setAddressCandidates] = useState<string[]>([]);
  const roomId = currentRoom?.id;
  useEffect(() => {
    if (selectItems || !roomId) return;
    let alive = true;
    (async () => {
      try {
        const data = await api.getVoiceAddressCandidates(roomId);
        if (alive) setAddressCandidates(data.candidates.map((c) => c.text));
      } catch { /* 候補が無いだけ */ }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  // ★ 開いた直後のフォーカス先 (2026-09-05)。詳細は textarea 側のコメント。
  const boxRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // 音声再生 state (#248)
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);

  const nav = selectItems
    ? navFor(selectItems(messages, userId as string, currentRoom ?? null), currentId)
    : voiceNav(messages, currentId, userId as string, allowMemberEdit, botIds, isGuest);
  const current = nav.current;
  const originalText = (textOf ?? transcriptionText)(current);
  const filePath = current?.media?.[0]?.file_path;
  const audioUrl = filePath ? `/media/${filePath}` : null;
  const dirty = editText.trim() !== originalText.trim();

  // ★ フォーカス (開いた直後・前/次で移った直後)。
  //   #604 (2026-10-15 利用者判断): PC (マウスとキーボード) は入力欄へ当てる (カーソルは最後)。
  //   スマホ・タブレットは 09-05 の判断どおり当てない (仮想キーボードが再生バーを押し出す) が、
  //   フォーカスは編集画面の中に残す。入力欄は移るたびに作り直されるので、放っておくとフォーカスが裏の画面へ落ちる
  useEffect(() => {
    const box = boxRef.current;
    const ta = textareaRef.current;
    if (isDesktopPointer() && ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    } else if (box && !box.contains(document.activeElement)) {
      box.focus();
    }
  }, [currentId]);

  // 対象切替 (初期表示含む) でテキストと音声 state を読み直す
  useEffect(() => {
    setEditText(originalText);
    setSaveError(null);
    setIsPlaying(false);
    setProgress(0);
    setCurrentTime(0);
    setDuration(0);
    if (audioRef.current) {
      audioRef.current.volume = (parseInt(localStorage.getItem('voiceVolume') || '80', 10)) / 100;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId]);

  // ★ 前 / 次で移ると <audio> は作り直される (key={currentId})。ブラウザは画面から外した音声を止めないので、
  //   外れる前に止める (10-15 実機: Alt+→ で移っても前の音声が鳴り続けた)
  useEffect(() => {
    const el = audioRef.current;
    return () => { el?.pause(); };
  }, [currentId]);

  // ★ #380: 同時再生抑制の規約に参加する。この画面だけ参加しておらず、
  //   編集中に再生すると **裏のバブルが鳴りっぱなし**になり得た (VoiceBubble は参加済)。
  //   ここで止めるときは notifyAudioStopped を呼ばない —— 直前に相手が取った
  //   Wake Lock を解放してしまうため (useVoiceContinuousPlay)。
  useEffect(() => subscribeAudioStarted(currentId, () => {
    audioRef.current?.pause();
    setIsPlaying(false);
  }), [currentId]);

  const handlePlayPause = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.pause();
      releaseScreenIfFree();   // ★ 改善ループ 146
    } else {
      notifyAudioStarted(currentId);
      audio.volume = (parseInt(localStorage.getItem('voiceVolume') || '80', 10)) / 100;
      // ★ 断られたら再生中の見た目を戻す (2026-10-29 改善ループ 22 回目、吹き出しと同じ)
      audio.play()?.catch((e: unknown) => { setIsPlaying(false); if ((e as { name?: string })?.name !== 'AbortError') releaseScreenIfFree(); });
    }
    setIsPlaying(!isPlaying);
  };

  const handleTimeUpdate = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isFinite(audio.duration) && audio.duration > 0) {
      setDuration(audio.duration);
      setCurrentTime(audio.currentTime);
      setProgress((audio.currentTime / audio.duration) * 100);
    }
  };

  const handleLoadedMetadata = () => {
    const audio = audioRef.current;
    if (audio && isFinite(audio.duration)) setDuration(audio.duration);
  };

  const handleDurationChange = () => {
    const audio = audioRef.current;
    if (audio && isFinite(audio.duration)) setDuration(audio.duration);
  };

  /** 自分の再生バー (トランシーバーの経路) を相対でシークする */
  const seekBy = (by: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const dur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
    audio.currentTime = Math.min(Math.max(audio.currentTime + by, 0), dur);
    handleTimeUpdate();
  };

  const handleEnded = () => {
    setIsPlaying(false);
    setProgress(0);
    setCurrentTime(0);
  };

  const handleSeek = (e: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !audio.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    audio.currentTime = (x / rect.width) * audio.duration;
  };


  /**
   * 現在の編集を保存 (変更が無ければ no-op、無駄な version 増加を防ぐ)。
   *
   * ★ 無変更で保存しないのは親切ではなく要件 (#379): 版が積まれると `is_edited` が立ち、
   *   無変更保存が「人手訂正が確定した」の合図を偽装する。★ 10-16 からサーバも同じ文なら版を積まない
   *   (表示が古いまま保存されたときの二重の守り)。ここは送る前に止める側
   * ★★ 戻り値は成否。失敗したら **移動も終了もしない** —— 以前は握り潰して先へ進み、
   *   編集内容が黙って消えていた。
   */
  const saveCurrent = async (): Promise<boolean> => {
    const text = editText.trim();
    if (!text || text === originalText.trim()) return true;
    setSaving(true);
    setSaveError(null);
    try {
      if (save) { await save(currentId, text); return true; }   // #379: 注入された保存 (store 同期は呼び出し側)
      const data = await api.editTranscription(currentId, text);
      useMessageStore.getState().updateTranscription(currentId, {
        formatted_text: data.transcription.formatted_text,
        version: data.transcription.version,
        status: 'done',
      });
      return true;
    } catch (err) {
      console.error('Edit error:', err);
      setSaveError('保存できませんでした。通信状態や編集の権限を確認してください。');
      return false;
    } finally {
      setSaving(false);
    }
  };

  // 前/次へ移動 (未保存は自動保存してから)
  const goTo = async (targetId: string | null) => {
    if (!targetId || saving) return;
    if (!await saveCurrent()) return;   // ★ 保存できていないなら移動しない
    setCurrentId(targetId);
  };

  // 確定: 保存して開いたまま (連続編集前提)
  const handleConfirm = async () => {
    await saveCurrent();
  };

  // 戻る: 未保存なら保存してから閉じる
  const handleBack = async () => {
    if (!await saveCurrent()) return;   // ★ 保存できていないなら閉じない (編集を捨てない)
    onClose();
  };

  // #604 PC のショートカット (読み分けは utils/voiceEditKeys.ts)。動きはボタンと同じ
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    // ★ Tab は編集画面の中を回す (最後の次は最初へ)。抜けると裏のトーク画面を回ってしまう
    //   ★ 通話履歴の編集画面の再生バーは <audio controls> (2026-10-16 まで輪に入っていなかった)
    if (e.key === 'Tab' && boxRef.current) {
      const items = [...boxRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), textarea, input:not([disabled]), audio[controls], [tabindex="0"]')];
      if (items.length > 0) {
        const first = items[0];
        const last = items[items.length - 1];
        const goingOut = e.shiftKey ? (t === first || t === boxRef.current) : t === last;
        if (goingOut) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
      return;
    }
    const action = voiceEditKeyAction({
      key: e.key, code: e.code, keyCode: e.keyCode, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
      // ★ 変換中。Safari は keyCode 229 でしか分からないことがある (229 の扱いは voiceEditKeys.ts)
      isComposing: e.nativeEvent.isComposing,
    }, { inTextarea: t.tagName === 'TEXTAREA', onButton: t.tagName === 'BUTTON' || t.tagName === 'INPUT' });
    if (!action) return;
    // ★ Alt+← はブラウザの「戻る」、Esc は裏の画面の閉じる処理にもなるので、ここで止める
    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent.stopPropagation();
    if (action === 'next') void goTo(nav.nextId);
    else if (action === 'prev') void goTo(nav.prevId);
    else if (action === 'confirm') { if (!saving && dirty) void handleConfirm(); }
    else if (action === 'back') void handleBack();
    else if (action === 'toggle' || action === 'back10' || action === 'fwd10') {
      // ★ 通話履歴 (再生バーを差し込まれた経路) は要素を持たないので、音声の ID 宛に頼む (時刻タグのシークと同じ道)
      const injectedId = renderPlayer && audioIdOf && current ? audioIdOf(current) : null;
      const by = action === 'back10' ? -10 : 10;
      if (injectedId) {
        if (action === 'toggle') requestAudioToggle(injectedId);
        else requestAudioSeek(injectedId, { by });
      } else if (action === 'toggle') {
        handlePlayPause();
      } else {
        seekBy(by);
      }
    }
  };

  if (!current) {
    // 対象が見つからない (削除等) → 閉じる
    return null;
  }

  return (
    <div className="modal-overlay" onClick={handleBack}>
      <div
        ref={boxRef}
        tabIndex={-1}
        className="modal-box voice-edit-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="voice-edit-header">
          <h3>{title}</h3>
          {nav.total > 1 && (
            <span className="voice-edit-position">{nav.index + 1} / {nav.total}</span>
          )}
        </div>

        {/* #248: textarea の上に再生 slider を配置、編集しながら音声を seek 可能に */}
        {/* ★ #379: 再生バーは注入可 (添付音声は #380 の MediaAudio を渡す) */}
        {renderPlayer && current && renderPlayer(current)}
        {/* ★ 時刻タグへ飛ぶバー。添付音声の編集 (#379 の経路) でだけ出る。
            audioId は呼び出し側が渡す —— この modal は media の形を知らない */}
        {audioIdOf && current && audioIdOf(current) && (
          <TranscriptSeekBar text={editText} audioId={audioIdOf(current)!} />
        )}
        {!renderPlayer && audioUrl && (
          <div className="voice-edit-player">
            <audio
              key={currentId}
              ref={audioRef}
              src={audioUrl}
              onTimeUpdate={handleTimeUpdate}
              onLoadedMetadata={handleLoadedMetadata}
              onDurationChange={handleDurationChange}
              onEnded={handleEnded}
              preload="metadata"
            />
            <button
              type="button"
              className="voice-edit-play-btn"
              onClick={handlePlayPause}
              aria-label={isPlaying ? '一時停止' : '再生'}
              title="再生 / 一時停止 (Ctrl+Space)"
            >
              {isPlaying ? '⏸' : '▶'}
            </button>
            <div className="voice-edit-progress" onClick={handleSeek}>
              <div className="voice-edit-progress-track">
                <div className="voice-edit-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            </div>
            <span className="voice-edit-time">
              {formatDuration(currentTime)} / {formatDuration(duration)}
            </span>
          </div>
        )}

        {saveError && <p className="voice-edit-error" role="alert">{saveError}</p>}

        <textarea
          key={currentId}
          ref={textareaRef}
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
          /* ★ autoFocus を外した (2026-09-05)。スマホで開くと仮想キーボードが自動で出て、
             上の音声プレイヤーが画面から押し出されていた。
             ★★ **前/次 で移動した後も当てない。** `key={currentId}` で移動のたびに作り直される
             ため、autoFocus を残すと移動のたびにキーボードが出る。連続編集が 1 タップ増えるが、
             ★ user 判断は「広いエリアで内容を確認して、修正が必要ならタップする」 ——
             移動直後は**読む場面**であって打つ場面ではない、という整理。
             ★ フォーカス先は modal-box (boxRef)。当てないと Tab が裏のトーク画面へ抜ける。
             ★★ #604 (2026-10-15): ただし **PC (マウスとキーボード) は当てる** (仮想キーボードが無いので
             押し出しが起きず、毎回クリックするのが手間だった)。判定と処理は上の useEffect */
          rows={6}
        />

        {/* 宛名の候補 (2026-10-16): 押すと冒頭の呼びかけを差し替える (無ければ先頭に足す)。保存は確定 / 移動で */}
        {addressCandidates.length > 0 && (
          <div className="voice-edit-addresses" aria-label="宛名の候補">
            <span className="voice-edit-addresses-label">宛名</span>
            {addressCandidates.map((c) => (
              <button
                key={c}
                type="button"
                className="voice-edit-address"
                onClick={() => {
                  setEditText((t) => applyAddress(t, c));
                  textareaRef.current?.focus();
                }}
              >
                {c}
              </button>
            ))}
          </div>
        )}

        {/* 連続編集ナビ: 前/次 で隣の音声へ (未保存は自動保存) */}
        <div className="voice-edit-nav">
          <button
            type="button"
            className="btn-nav"
            onClick={() => goTo(nav.prevId)}
            disabled={!nav.prevId || saving}
          >
            ← 前 <kbd className="voice-edit-kbd">Alt+←</kbd>
          </button>
          <button
            type="button"
            className="btn-nav"
            onClick={() => goTo(nav.nextId)}
            disabled={!nav.nextId || saving}
          >
            次 → <kbd className="voice-edit-kbd">Alt+→</kbd>
          </button>
        </div>

        <div className="voice-edit-buttons">
          <button className="btn-cancel" onClick={handleBack}>戻る <kbd className="voice-edit-kbd">Esc</kbd></button>
          <button className="btn-primary" onClick={handleConfirm} disabled={saving || !dirty}>
            {saving ? '保存中...' : <>確定 <kbd className="voice-edit-kbd">Ctrl+Enter</kbd></>}
          </button>
        </div>
      </div>
    </div>
  );
}

export default VoiceEditModal;
