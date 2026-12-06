import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { getSocket } from '../../services/socket';
import { api } from '../../services/api';
import { sendRoomMessage } from '../../services/sendRoomMessage';
import { useMessageStore } from '../../stores/messageStore';
import { useRoomStore } from '../../stores/roomStore';
import { useAgentStore } from '../../stores/agentStore';
import { useAuthStore } from '../../stores/authStore';
import { isAdmin } from '../../utils/permissions';
import { buildAgentPrefill, extractAgentBody } from '../../utils/agentPrefill';
import { shouldOpenAgentPanel, nextSlashAction, mergePromptInsertion, promptInsertionSelection } from '../../utils/agentPanelRules';
import type { Hole } from '../../utils/agentPanelRules';
import { detectMentionQuery, insertMentionAtCursor } from '../../utils/mentionInput';
import VoiceRecorder from './VoiceRecorder';
import StampPicker from '../stamp/StampPicker';
import MentionPicker from './MentionPicker';
import type { MentionCandidate } from './MentionPicker';
import { leadingAgentMentions, replaceLeadingAgentMentions } from '../../utils/sentToAgent';
import AgentPanel from './AgentPanel';
import type { AgentPanelMode } from './AgentPanel';
import type { PromptHistoryItem } from '../../services/api';
import { FILE_SIZE_LIMITS, TYPING_DEBOUNCE, UPLOAD_DELAY, ATTACH_ACCEPT } from '../../constants/ui';
import { Mic, ChevronDown } from 'lucide-react';
import type { Stamp } from '../../types';
import './MessageInput.css';
import { unlockAudio } from '../../services/audioContext';
import { replyBarText } from '../../utils/replyQuote';
import { notifyFailure } from '../../stores/confirmStore';
import { holdAudio, releaseAudio } from '../../utils/audioExclusive';
import { arrivedAfter, lastMessageId } from '../../services/failedSend';
import { useTransientMessage } from '../../hooks/useTransientMessage';

/**
 * #619 送れなかった音声・写真。手元に残して「もう一度送る」を出す (以前は失敗を出すだけで録音・写真は消えた)。
 * sinceId = 送る前の部屋の最後の投稿 (もう一度送る前に、実は届いていたかを確かめる基準)。
 * ★ 部屋を移ると入力欄ごと作り直すので消える (改善ループ 64: 次の部屋へ持ち越さない)
 */
type FailedSend = { sinceId: string | null; reason: string } & (
  | { kind: 'voice'; blob: Blob; mimeType: string; replyToId: string | null }
  | { kind: 'media'; files: File[] }
);

/** 入力欄が伸びる上限 (px)。★ MessageInput.css の `.message-input-text { max-height }` と同じ値にすること
 *  (2026-10-16 まで JS は 150 で、CSS の 120 が勝っていた = 150 は効いていなかった) */
const MAX_INPUT_HEIGHT = 120;

/** useTransceiver の返す制御 object のうち MessageInput が使う部分 */
interface TransceiverControls {
  isConnected: boolean;
  isProducing: boolean;
  startProducing: (track: MediaStreamTrack) => void;
  stopProducing: () => void;
}

interface MessageInputProps {
  roomId: string;
  transceiver?: TransceiverControls | null;
  /** #513 畳める入力欄 (マルチトークのパネルの中)。普段は 1 行の帯 + マイクだけにし、押したら重ねて広げる */
  collapsible?: boolean;
  /** 11-28 案 A: 広げた入力欄がトークに重なる高さ (px)。閉じたら 0。トークの側がずらすかを決める (utils/composerShift) */
  onOverlapChange?: (px: number) => void;
}

function MessageInput({ roomId, transceiver, collapsible = false, onOverlapChange }: MessageInputProps) {
  const [text, setText] = useState('');
  // #513 広げているか。畳める設定が無ければ常に広げた扱い。★ 畳んでも部品は消さない (書きかけを残す)
  const [expanded, setExpanded] = useState(false);
  const collapse = () => { if (collapsible) setExpanded(false); };
  const containerRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  // 11-28 案 A: 広げた入力欄がトークに重なる高さを知らせる。背が変われば (行が増えた・返信先が付いた) 知らせ直す
  useEffect(() => {
    if (!collapsible || !onOverlapChange) return;
    if (!expanded) { onOverlapChange(0); return; }
    const measure = () => {
      const sheet = sheetRef.current, box = containerRef.current;
      if (sheet && box) onOverlapChange(Math.max(0, sheet.offsetHeight - box.offsetHeight));
    };
    measure();
    if (typeof ResizeObserver === 'undefined' || !sheetRef.current) return;
    const ro = new ResizeObserver(measure);
    ro.observe(sheetRef.current);
    return () => ro.disconnect();
  }, [collapsible, expanded, onOverlapChange]);
  const [isSending, setIsSending] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  // ★ リファクタリングループ 22: 出して N 秒後に消す知らせは useTransientMessage で (前のタイマーが次の知らせを早く消していた)
  const [uploadError, showUploadError] = useTransientMessage();
  const [failedSend, setFailedSend] = useState<FailedSend | null>(null);
  const [sendNotice, showSendNotice] = useTransientMessage();
  const [recorderStream, setRecorderStream] = useState<MediaStream | null>(null);
  const [showStamps, setShowStamps] = useState(false);
  const [showMention, setShowMention] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { replyTo, clearReplyTo, setReplyTo, pendingAgentMessage, clearPendingAgentMessage } = useMessageStore();
  const { members } = useRoomStore();
  // #338 Phase 1: アプリ内アシスタントの identity（🤖ボタンの宛先メンションに使う）
  const { assistantUserId, assistantName, fetchIdentity } = useAgentStore();
  useEffect(() => { fetchIdentity(); }, [fetchIdentity]);
  // アシスタントが当該ルームの member の時だけ🤖ボタンを出す（不在ルームで召喚を差し出さない）
  const assistantInRoom = !!assistantUserId && !!assistantName
    && members.some(m => m.user_id === assistantUserId);

  // 宛先選択後に埋める本文を保持（入口B。null なら入口A=ボタンでメンションのみ prepend）

  /** focus して指定範囲を選択する。end 省略で末尾にカーソル */
  const focusTextareaRange = useCallback((start?: number, end?: number) => {
    setTimeout(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      const s = start ?? ta.value.length;
      ta.setSelectionRange(s, end ?? s);
      // 差し込んだ本文が複数行のことがあるので高さも合わせる (handleInput は user 入力でしか走らない)
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, MAX_INPUT_HEIGHT) + 'px';
    }, 0);
  }, []);

  const focusTextareaEnd = useCallback(() => focusTextareaRange(), [focusTextareaRange]);

  // ★ #513 返信先が付いたら広げる。返信も「エージェントに送る」(下の入口B) も返信先を付けるので、ここ 1 か所で両方を拾う。
  //   畳んだままだと、文字が入ったのに何も起きないように見える
  useEffect(() => {
    if (collapsible && replyTo) {
      setExpanded(true);
      focusTextareaEnd();
    }
  }, [collapsible, replyTo, focusTextareaEnd]);

  // #354 🤖 パネル。null = 閉。'compose' = 宛先 + 最近の指示、'target-only' = 宛先のみ (入口B)
  const [agentPanel, setAgentPanel] = useState<AgentPanelMode | null>(null);
  // PC で `/` から開いたか (絞り込み文字列を textarea 側で持つため)
  const [slashMode, setSlashMode] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');

  // #253: cc-proj を mention picker に virtual user として表示
  // #333: mount 時に加え、picker を開く遷移でも再取得（新規 cc project を reload なしで反映）
  const [ccProjects, setCcProjects] = useState<Array<{ name: string }>>([]);
  const refreshCcProjects = useCallback(() => {
    api.getCcProjects().then(d => setCcProjects(d.projects || [])).catch(() => {});
  }, []);
  useEffect(() => { refreshCcProjects(); }, [refreshCcProjects]);
  const mentionMembers = useMemo<MentionCandidate[]>(() => {
    const ccMembers = ccProjects.map(p => ({
      user_id: `cc:${p.name}`,
      display_name: `cc-${p.name}`,
      avatar_url: null,
      is_cc: true,
    }));
    return [...members, ...ccMembers];
  }, [members, ccProjects]);

  // #338 Phase 1: 🤖 の宛先候補 = アシスタント + (admin/AI班 のみ) cc-* 。既存 mention 候補と同ソース。
  // Q3: cc-* は一般ユーザーには出さず AI班のみ。管理者ロールを AI班の proxy として gate。
  const { user } = useAuthStore();
  const isAdminUser = isAdmin(user);
  const agentTargets = useMemo<MentionCandidate[]>(() => {
    if (!assistantName) return [];
    const list: MentionCandidate[] = [{ user_id: assistantUserId || 'assistant', display_name: assistantName, avatar_url: null }];
    if (isAdminUser) {
      list.push(...ccProjects.map(p => ({ user_id: `cc:${p.name}`, display_name: `cc-${p.name}`, avatar_url: null, is_cc: true })));
    }
    return list;
  }, [assistantName, assistantUserId, isAdminUser, ccProjects]);

  // #354 このルームで自分が過去に送った「@宛先 + 本文」を再利用する。登録という手間を
  // 発生させないため、専用の登録先は持たず messages をそのまま読む。
  const [promptHistory, setPromptHistory] = useState<PromptHistoryItem[]>([]);
  // ☆ で固定した指示 (2026-11-01、docs/02 prompt_pins)。古くなっても履歴から押し出されない
  const [pinnedPrompts, setPinnedPrompts] = useState<PromptHistoryItem[]>([]);
  const [targetCounts, setTargetCounts] = useState<Record<string, number>>({});
  // ★ 改善ループ 151: 名前の並びが同じなら、同じ配列を使い回す。宛先の一覧 (agentTargets) は中身が同じでも作り直されるので、
  //   そのたびに指示の履歴を引き直し、部屋を開くたびに同じ読み込みが 2 本飛んでいた (7 日で 392 組)
  const targetKey = JSON.stringify(agentTargets.map(t => t.display_name));
  const targetNames = useMemo(() => JSON.parse(targetKey) as string[], [targetKey]);
  // 本体で絞り込んだときの文字 (下の effect)
  const searchedQueryRef = useRef('');
  const refreshPromptHistory = useCallback(() => {
    if (!roomId || targetNames.length === 0) return;
    api.getPromptHistory(roomId, targetNames)
      .then(d => {
        // ★ 絞り込み中は、絞っていない一覧で上書きしない (下の本体での絞り込みが出したものを残す)
        if (!searchedQueryRef.current) setPromptHistory(d.items || []);
        setPinnedPrompts(d.pinned || []); setTargetCounts(d.target_counts || {});
      })
      .catch(() => {});
  }, [roomId, targetNames]);
  // ★ `/` のあとに打った文字は本体で探す (改善ループ 37)。返ってきた 30 件の中だけを絞ると、
  //   それより古い指示は打っても無いように見えた。打つたびに引かないよう少し待つ。宛先チップの回数は変えない
  // ★ どの部屋で探したかも覚える (改善ループ 39)。文字だけを覚えていると、絞り込み中に部屋を移ったとき
  //   「もう探した」と見なして探し直さず、部屋替えで捨てた一覧が空のまま残った
  const searchedRoomRef = useRef('');
  useEffect(() => {
    const q = slashMode ? slashQuery.trim() : '';
    if (!roomId || targetNames.length === 0) return;
    if (q === searchedQueryRef.current && (!q || roomId === searchedRoomRef.current)) return;
    const timer = setTimeout(() => {
      searchedQueryRef.current = q;
      searchedRoomRef.current = roomId;
      api.getPromptHistory(roomId, targetNames, 30, q || undefined)
        .then(d => { if (searchedQueryRef.current === q && searchedRoomRef.current === roomId) setPromptHistory(d.items || []); })
        .catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [slashMode, slashQuery, roomId, targetNames]);
  // 開いた瞬間に「履歴があるか」で挙動を分けるので先読みしておく (ルーム切替時は一旦捨てる)
  useEffect(() => {
    setPromptHistory([]);
    setPinnedPrompts([]);
    setTargetCounts({});
    refreshPromptHistory();
  }, [refreshPromptHistory]);

  const closeAgentPanel = useCallback(() => {
    setAgentPanel(null);
    if (slashMode) setText('');  // `/` で開いたときは打った `/` ごと消す
    setSlashMode(false);
    setSlashQuery('');
    focusTextareaEnd();
  }, [slashMode, focusTextareaEnd]);

  const openAgentPanel = useCallback((mode: AgentPanelMode) => {
    setAgentPanel(mode);
    setShowMention(false);
    setShowStamps(false);
    if (mode === 'compose') refreshPromptHistory();  // 直前に送った指示も拾えるよう毎回最新化
    // スマホ: ソフトキーボードが出たままだと 2-3 件しか見えないので閉じる
    if (window.innerWidth < 768) textareaRef.current?.blur();
  }, [refreshPromptHistory]);

  // ★ 宛先の帯は押すたびに、その場で入力欄の先頭の宛先を差し替える (2026-10-24 小野さん判断 案 C、「決定」なし)。
  //   どれが選ばれているかは入力欄の先頭から決める (手で消しても帯と食い違わない)。
  //   @アシスタント は先頭でないと応答しないので先頭に置く。帯は入力欄を触るか送信すると閉じる
  const selectedAgentTargets = useMemo(() => leadingAgentMentions(text, targetNames), [text, targetNames]);
  const changeAgentTargets = useCallback((names: string[]) => {
    if (slashMode) {
      setText(replaceLeadingAgentMentions('', names, targetNames, assistantName));  // `/朝礼` 等の絞り込み文字列は宛先で置き換える
      setSlashMode(false);
      setSlashQuery('');
    } else {
      setText(prev => replaceLeadingAgentMentions(prev, names, targetNames, assistantName));
    }
  }, [slashMode, targetNames, assistantName]);

  // 過去の指示を挿入。表示されていた文字列 (宛先込みの全文) がそのまま入る。送信はしない。
  // ☆ / ★ を押した。終わったら取り直す (固定した行は「最近の指示」から外れる・外したら戻る)
  const togglePromptPin = useCallback((item: PromptHistoryItem, pin: boolean) => {
    if (!roomId) return;
    (pin ? api.pinPrompt(roomId, item.content) : api.unpinPrompt(roomId, item.content))
      .then(() => refreshPromptHistory())
      // ★ 改善ループ 153: 失敗を黙って捨てていた (「固定できるのは 1 部屋 50 本まで」も圏外も、押して何も起きないだけだった)
      .catch((err) => { void notifyFailure(pin ? '指示の固定' : '指示の固定を外す操作', err); });
  }, [roomId, refreshPromptHistory]);

  // #358 変動する部分 (穴) があれば、そこを選択状態にして入れる。打てば置き換わり、
  // 打たなければ前回値のまま送れる。スマホでカーソルを数字に合わせる操作が消えるのが要。
  const insertPromptHistory = useCallback((content: string, holes: Hole[]) => {
    setAgentPanel(null);
    setSlashMode(false);
    setSlashQuery('');
    const selection = promptInsertionSelection(text, content, slashMode, holes);
    setText(prev => mergePromptInsertion(prev, content, slashMode));
    if (selection) focusTextareaRange(selection.start, selection.end);
    else focusTextareaEnd();
  }, [slashMode, text, focusTextareaEnd, focusTextareaRange]);

  // 🤖ボタン: 選ぶものが無い(履歴0件かつ宛先1つ)なら従来どおり 1 タップで即挿入。
  // 使い込んで履歴が溜まるとパネルが現れる (初見のユーザーに選択肢を突きつけない)。
  const onAgentButtonClick = useCallback(() => {
    if (agentPanel) { closeAgentPanel(); return; }
    if (!shouldOpenAgentPanel({ historyCount: promptHistory.length + pinnedPrompts.length, targetCount: agentTargets.length })) {
      if (assistantName) { changeAgentTargets([assistantName]); focusTextareaEnd(); }
      return;
    }
    openAgentPanel('compose');
  }, [agentPanel, closeAgentPanel, promptHistory.length, pinnedPrompts.length, agentTargets.length, assistantName, changeAgentTargets, focusTextareaEnd, openAgentPanel]);

  // 入口B: コンテキストメニュー「エージェントに送る」が対象 message を積んだら消費する。
  // admin で宛先が複数なら本文を入力欄に入れて宛先の帯を開く (押した宛先が先頭に入る)、単一なら直 prefill。
  useEffect(() => {
    if (!pendingAgentMessage) return;
    const msg = pendingAgentMessage;
    clearPendingAgentMessage();
    setReplyTo(msg);
    if (agentTargets.length > 1) {
      setText(extractAgentBody(msg));
      // 本文は既にあるので、ここで見せるのは宛先だけ (履歴を出すと文脈が壊れる)
      openAgentPanel('target-only');
    } else if (assistantName) {
      setText(buildAgentPrefill({ assistantName, message: msg }));
      focusTextareaEnd();
    }
  }, [pendingAgentMessage, clearPendingAgentMessage, setReplyTo, agentTargets.length, assistantName, focusTextareaEnd, openAgentPanel]);

  const emitTyping = () => {
    const socket = getSocket();
    if (!socket) return;
    socket.emit('typing:start', roomId);
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      socket.emit('typing:stop', roomId);
    }, TYPING_DEBOUNCE);
  };

  // 1 打鍵ぶんの処理。入力 → typing 通知 → @メンション検知 → slash/パネルの処分、の順。
  // 判断は純関数 (detectMentionQuery / nextSlashAction) に出し、ここは setState の配線だけ。
  const handleTextChange = (value: string, cursorPos: number) => {
    setText(value);
    emitTyping();

    const mentionQ = detectMentionQuery(value, cursorPos);
    if (mentionQ !== null) {
      if (!showMention) refreshCcProjects(); // #333: picker 開時に cc-project 一覧を最新化
      setMentionQuery(mentionQ);
      setShowMention(true);
    } else {
      setShowMention(false);
    }

    // #354 `/` トリガ (PC のみ)。入力欄が空のときだけ開く — `docs/05` や `src/app.mts`
    // のようなパスを日常的に打つので、どこでも開くと誤爆が止まらない。
    const action = nextSlashAction({
      slashMode, panelMode: agentPanel, prevText: text, nextText: value,
      isDesktop: window.innerWidth >= 768, assistantInRoom,
    });
    switch (action.kind) {
      case 'filter':
        setSlashQuery(action.query);
        break;
      case 'exit-slash':
        setAgentPanel(null); setSlashMode(false); setSlashQuery('');
        break;
      case 'close-panel':
        setAgentPanel(null);
        break;
      case 'open-slash':
        setSlashMode(true); setSlashQuery(action.query); openAgentPanel('compose');
        break;
    }
  };

  const handleSend = async () => {
    const content = text.trim();
    if (!content || isSending) return;
    setAgentPanel(null);  // ★ 宛先の帯は送信で閉じる (案 C)

    setIsSending(true);
    try {
      // socket で送る (切れていればつながり直すのを待つ、#537)。判断は sendRoomMessage に集約 (docs/05 §4)
      await sendRoomMessage({ roomId, content, replyTo: replyTo?.id ?? null });
      setText('');
      collapse();   // #513 送ったら畳む
      // textarea の高さをリセット (ref 経由。querySelector は複数 room 表示等で誤爆源)
      const textarea = textareaRef.current;
      if (textarea) textarea.style.height = 'auto';
      clearReplyTo();
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      getSocket()?.emit('typing:stop', roomId);
    } catch (err) {
      console.error('Send error:', err);
      // ★ #537 送れなかったことを知らせる (入力欄の文は残っている)。以前は何も出なかった
      showUploadError(err instanceof Error ? err.message : '送れませんでした。もう一度送ってください', 8000);
    } finally {
      setIsSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // #513 Esc で畳む (メンション・エージェントの一覧が開いている間は、そちらを閉じる方に譲る)
    if (collapsible && e.key === 'Escape' && !showMention && !agentPanel) {
      e.preventDefault();
      collapse();
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleSend();
    }
  };

  // textarea 自動拡張
  const handleInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    const textarea = e.target as HTMLTextAreaElement;
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, MAX_INPUT_HEIGHT) + 'px';
  };

  // ＋ボタン / 貼り付け 共用のアップロード処理
  const uploadFiles = async (files: File[]) => {
    if (!files || files.length === 0) return;

    // Client-side file size check
    const limits = FILE_SIZE_LIMITS;
    for (const file of files) {
      const type = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : 'default';
      const maxMB = limits[type];
      if (file.size > maxMB * 1024 * 1024) {
        showUploadError(`${file.name || 'ファイル'} のサイズが上限（${maxMB}MB）を超えています`, 5000);
        return;
      }
    }

    setIsSending(true);
    setUploadProgress(0);
    showUploadError('');
    const sinceId = lastMessageId(useMessageStore.getState().messages);
    try {
      await api.uploadMedia(roomId, files, (progress) => {
        setUploadProgress(progress);
      });
      // Re-fetch messages and scroll to bottom
      await useMessageStore.getState().fetchMessages(roomId);
      window.dispatchEvent(new CustomEvent('scroll:bottom'));
      collapse();   // #513 送ったら畳む
      setTimeout(async () => {
        await useMessageStore.getState().fetchMessages(roomId);
        window.dispatchEvent(new CustomEvent('scroll:bottom'));
      }, UPLOAD_DELAY);
    } catch (err) {
      // #619 選んだ写真・ファイルを残して「もう一度送る」を出す (理由はそこに出し続ける)
      setFailedSend({ kind: 'media', files, sinceId, reason: err instanceof Error ? err.message : String(err) });
    } finally {
      setIsSending(false);
      setUploadProgress(null);
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    await uploadFiles(files);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // クリップボード貼り付け (Ctrl+V) で画像/ファイルを ＋ボタンと同じ経路でアップロード
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (isSending) return;
    const files = Array.from(e.clipboardData?.items || [])
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (files.length === 0) return; // テキスト等の貼り付けは従来どおり通す

    e.preventDefault();
    // スクショ等は name が無いことがあるので合成 (拡張子は mime から)
    const named = files.map((f, i) => {
      if (f.name) return f;
      const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      return new File([f], `pasted-${Date.now()}-${i}.${ext}`, { type: f.type });
    });
    uploadFiles(named);
  };

  // ★ 改善ループ 140: 録音している間は音を掴む。鳴っているもの (読み上げ・音声メッセージ) は止まり、自動の読み上げは始まらない。
  //   掴まないと AI の返事の読み上げが録音に入り、トランシーバーではそのまま相手全員に流れた
  useEffect(() => {
    if (!recorderStream) return;
    const id = `rec:${roomId}`;
    holdAudio(id);
    return () => releaseAudio(id);
  }, [recorderStream, roomId]);

  const handleMicClick = async () => {
    unlockAudio();   // ★ #562 タップの中で (await より前に) 音量ゲージの AudioContext を動かし始める (iPhone)
    // 事前チェック: insecure context (HTTPS 未対応) では mediaDevices が undefined になる
    if (!window.isSecureContext) {
      showUploadError('マイクの利用には HTTPS 接続が必要です。HTTPS で再度アクセスするか、管理者に確認してください。', 8000);
      return;
    }
    // ★ 157: 安全な接続なのにマイクの口が無い (LINE などのアプリ内ブラウザ)。以前は上と同じ「HTTPS 接続が必要です」が出ていた
    if (!navigator.mediaDevices) {
      showUploadError('このブラウザではマイクを使えません。Tealus のアプリか、Safari・Chrome で開いてください。', 8000);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      setRecorderStream(stream);
      // トランシーバー ON ならユーザ↔ユーザ PTT 配信のため mediasoup にも流す
      if (transceiver?.isConnected) {
        transceiver.startProducing(stream.getAudioTracks()[0]);
      }
    } catch (err) {
      const e = err as { name?: string; message?: string };
      let message;
      if (e.name === 'NotAllowedError') {
        message = 'マイクへのアクセスがブラウザで拒否されました。ブラウザ設定でマイク許可を有効にしてください。';
      } else if (e.name === 'NotFoundError') {
        message = 'マイクが見つかりません。マイクを接続してから再度お試しください。';
      } else if (e.name === 'NotReadableError') {
        message = 'マイクが他のアプリで使用中の可能性があります。他のアプリを閉じて再度お試しください。';
      } else {
        // ★ 改善ループ 153: ブラウザの英語の例外文をそのまま出していた (アプリ内ブラウザでは「undefined is not an object…」)
        console.error('[mic] getUserMedia failed:', e.name, e.message);
        message = (navigator as { mediaDevices?: unknown }).mediaDevices
          ? 'マイクを使えませんでした。もう一度お試しください。'
          : 'このブラウザではマイクを使えません。Tealus のアプリか、Safari・Chrome で開いてください。';
      }
      showUploadError(message, 8000);
    }
  };

  // retryReplyTo: もう一度送るときは、最初に送ったときの宛先を使う (#619)。null = 返信なしで送ったもの。
  // ★ 改善ループ 138: 以前は既定引数で、返信なし (undefined) の送り直しに「いま選んでいる返信先」が付き、その返信先も消していた
  const handleVoiceSend = async (blob: Blob, mimeType: string, retryReplyTo?: string | null) => {
    const isRetry = retryReplyTo !== undefined;
    const replyToId = isRetry ? retryReplyTo ?? undefined : replyTo?.id;
    if (transceiver?.isProducing) transceiver.stopProducing();
    setRecorderStream(null);

    setIsSending(true);
    setUploadProgress(0);
    const sinceId = lastMessageId(useMessageStore.getState().messages);
    try {
      await api.uploadVoice(roomId, blob, (progress) => {
        setUploadProgress(progress);
      }, replyToId);
      // 送り直しは、いま選んでいる返信先が送った宛先と同じときだけ消す (別の用で選んだものは残す。改善ループ 139)
      if (!isRetry || (replyToId && useMessageStore.getState().replyTo?.id === replyToId)) clearReplyTo();
      collapse();   // #513 送ったら畳む (★ 2026-10-24 まで音声だけ抜けていて、返信を押して音声で返すと入力欄が残っていた)
      // Re-fetch messages and scroll to bottom
      await useMessageStore.getState().fetchMessages(roomId);
      window.dispatchEvent(new CustomEvent('scroll:bottom'));
    } catch (err) {
      // #619 録音を残して「もう一度送る」を出す (以前は録り直しだった)
      setFailedSend({ kind: 'voice', blob, mimeType, replyToId: replyToId ?? null, sinceId, reason: err instanceof Error ? err.message : String(err) });
    } finally {
      setIsSending(false);
      setUploadProgress(null);
    }
  };

  // #619 もう一度送る。★ 送れていたのに返事だけ来なかったときに二重に送らないよう、先に部屋を読み直して確かめる
  const retryFailedSend = async () => {
    const f = failedSend;
    if (!f || isSending) return;
    setFailedSend(null);
    try {
      await useMessageStore.getState().fetchMessages(roomId);
      if (arrivedAfter(useMessageStore.getState().messages, f.sinceId, user?.id ?? '', f.kind)) {
        showSendNotice('送れていました (もう一度は送りません)', 5000);
        window.dispatchEvent(new CustomEvent('scroll:bottom'));
        return;
      }
    } catch { /* 読み直せなければ、そのまま送り直す (送れないときはまた残る) */ }
    if (f.kind === 'voice') await handleVoiceSend(f.blob, f.mimeType, f.replyToId);
    else await uploadFiles(f.files);
  };

  const sendStamp = async (stamp: Stamp) => {
    const replyToId = replyTo?.id ?? null;
    try {
      await api.request('POST', `/rooms/${roomId}/messages`, {
        content: stamp.id,
        type: 'stamp',
        reply_to: replyToId,   // ★ ループ 36 返信中なら返信先を付ける (以前は帯を消すだけで送っていなかった)
      });
      // 送っている間に別の投稿へ返信を付け替えていたら、その帯は残す (音声の送り直しと同じ)
      if (useMessageStore.getState().replyTo?.id === replyToId) clearReplyTo();
      collapse();   // #513 送ったら畳む
      await useMessageStore.getState().fetchMessages(roomId);
      window.dispatchEvent(new CustomEvent('scroll:bottom'));
    } catch (err) {
      console.error('Stamp send error:', err);
      notifyFailure('スタンプの送信', err);
    }
  };

  // アップロードの途中・失敗は、畳んでいても見せる
  const status = (
    <>
      {uploadError && (
        <div className="message-input-error">{uploadError}</div>
      )}
      {failedSend && (
        <div className="message-input-failed" role="alert">
          <span className="message-input-failed-text">
            {failedSend.kind === 'voice' ? '音声' : `写真・ファイル ${failedSend.files.length} 件`}を送れませんでした: {failedSend.reason}
          </span>
          <button className="message-input-failed-retry" onClick={retryFailedSend} disabled={isSending}>もう一度送る</button>
          <button className="message-input-failed-drop" onClick={() => setFailedSend(null)}>やめる</button>
        </div>
      )}
      {sendNotice && <div className="message-input-notice">{sendNotice}</div>}
      {uploadProgress !== null && (
        <div className="message-input-progress">
          <div className="message-input-progress-bar" style={{ width: `${uploadProgress}%` }} />
          <span className="message-input-progress-text">アップロード中... {uploadProgress}%</span>
        </div>
      )}
    </>
  );

  const micButton = (
    <button
      className="message-input-mic-main"
      onClick={handleMicClick}
      disabled={isSending}
      aria-label="音声で送る"
    >
      <Mic size={22} />
    </button>
  );

  const composer = (
    <>
      {replyTo && (
        <div className="message-input-reply">
          <span>{replyTo.sender_display_name}: {replyBarText(replyTo)}</span>
          <button onClick={clearReplyTo}>✕</button>
        </div>
      )}
      {showMention && (
        <MentionPicker
          members={mentionMembers}
          query={mentionQuery}
          onSelect={(name) => {
            const textarea = textareaRef.current;
            if (!textarea) return;
            const inserted = insertMentionAtCursor(text, textarea.selectionStart, name);
            if (!inserted) return;
            setText(inserted.text);
            setShowMention(false);
            focusTextareaRange(inserted.cursor);
          }}
          onClose={() => setShowMention(false)}
        />
      )}
      {agentPanel && (
        <AgentPanel
          targets={agentTargets}
          history={promptHistory}
          pinned={pinnedPrompts}
          onTogglePin={togglePromptPin}
          targetCounts={targetCounts}
          mode={agentPanel}
          query={slashMode ? slashQuery : ''}
          selected={selectedAgentTargets}
          onChangeTargets={changeAgentTargets}
          onSelectHistory={insertPromptHistory}
          onClose={closeAgentPanel}
        />
      )}
      <div className="message-input-row">
        <button
          className="message-input-attach"
          onClick={() => fileInputRef.current?.click()}
          disabled={isSending}
        >
          +
        </button>
        <button
          className="message-input-stamp"
          onClick={() => setShowStamps(!showStamps)}
          disabled={isSending}
          title="スタンプ"
        >
          😊
        </button>
        {assistantInRoom && (
          <button
            className="message-input-agent"
            onClick={onAgentButtonClick}
            disabled={isSending}
            title={promptHistory.length + pinnedPrompts.length > 0 || agentTargets.length > 1 ? 'エージェントに聞く（宛先・最近の指示）' : `${assistantName} に聞く`}
          >
            🤖
          </button>
        )}
        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileSelect}
          style={{ display: 'none' }}
          accept={ATTACH_ACCEPT}
          multiple
        />
        <textarea
          ref={textareaRef}
          className="message-input-text"
          value={text}
          onChange={(e) => handleTextChange(e.target.value, e.target.selectionStart)}
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onClick={() => { if (agentPanel && !slashMode) closeAgentPanel(); }}  // ★ 入力欄を触ったら宛先の帯を閉じる (案 C)
          placeholder={window.innerWidth >= 768 ? 'メッセージを入力（Ctrl+Enterで送信）' : 'メッセージを入力'}
          rows={collapsible ? 4 : 1}
          disabled={isSending}
        />
        {collapsible && (
          <button className="message-input-close" onClick={collapse} title="閉じる" aria-label="閉じる">
            <ChevronDown size={20} />
          </button>
        )}
        {text.trim() ? (
          <button
            className="message-input-send"
            onClick={handleSend}
            disabled={isSending}
          >
            ▶
          </button>
        ) : micButton}
      </div>

      {showStamps && (
        <StampPicker
          onSelect={sendStamp}
          onClose={() => setShowStamps(false)}
        />
      )}
    </>
  );

  const recorder = recorderStream && (
    <VoiceRecorder
      stream={recorderStream}
      onSend={handleVoiceSend}
      onCancel={() => {
        if (transceiver?.isProducing) transceiver.stopProducing();
        recorderStream.getTracks().forEach((t) => t.stop());
        setRecorderStream(null);
      }}
      isTransceiverActive={transceiver?.isProducing}
    />
  );

  if (!collapsible) {
    return (
      <div className="message-input-container">
        {status}
        {composer}
        {recorder}
      </div>
    );
  }

  // #513 畳める入力欄。帯は広げている間も下に残す (消すと入れ物の背が縮み、メッセージ欄が動く)。
  //   広げた入力は帯の上に重ねる (メッセージ欄を押し上げない = 見ていた位置がずれない)
  const draft = text.trim().split('\n')[0];
  return (
    <div ref={containerRef} className={`message-input-container collapsible ${expanded ? 'expanded' : ''}`}>
      {/* ★ 改善ループ 138: 広げている間は、失敗の帯・進み具合を広げた入力欄の中に出す (外に置くと入力欄の下に隠れ、「もう一度送る」が見えない) */}
      {!expanded && status}
      <div className="message-input-row message-input-collapsed" aria-hidden={expanded || undefined}>
        <button
          className={`message-input-bar ${draft ? 'has-draft' : ''}`}
          onClick={() => { setExpanded(true); focusTextareaEnd(); }}
          tabIndex={expanded ? -1 : undefined}
        >
          {draft ? `下書き: ${draft}` : 'メッセージを入力…'}
        </button>
        {!expanded && micButton}
      </div>
      {expanded && <div ref={sheetRef} className="message-input-sheet">{status}{composer}</div>}
      {recorder}
    </div>
  );
}

export default MessageInput;
