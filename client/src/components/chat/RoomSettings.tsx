import { useState, useEffect, useRef } from 'react';
import { INLINE_EDIT_KEY, isDesktopPointer } from '../../utils/inlineEdit';
import { api, type TtsOptions } from '../../services/api';
import { editAppUrls, type AppUrlsAction } from '../../utils/appUrlsEdit';
import type { AppUrl, Room } from '../../types';
import { useRoomStore } from '../../stores/roomStore';
import { useAuthStore } from '../../stores/authStore';
import { isGuest } from '../../utils/permissions';
import { errorText } from '../../utils/errorText';
import './RoomSettings.css';


/** agent-server /config/room/:roomId/settings 応答の settings 部 */
interface AgentSettings {
  response_mode?: string;
  enabled?: boolean;
  tts_model_uuid?: string;
  /** ★ 2026-09-26: 読み上げエンジン (未設定 = 全体の設定) / OpenAI・Gemini の声 */
  tts_engine?: string;
  tts_voice?: string;
  /** 2026-12-09: この部屋で投稿を読み上げる送り主 (利用者の id)。docs/07 §3.4 */
  tts_read_senders?: string[];
  /** ★ ほかの項目 (ダッシュボードで足されたもの等) も保存時に残す */
  [key: string]: unknown;
}

interface RoomSettingsProps {
  roomId: string;
  currentRoom: Room | null;
  isAdmin: boolean;
  isSysAdmin: boolean;
  selectRoom: (roomId: string) => Promise<void>;
  /** ★ 2026-10-08 個人設定だけを出す (DM 用。DM にはメンバー管理も管理者向けの設定も出さない) */
  personalOnly?: boolean;
  /** ★ 改善ループ 148: 個人設定を出さない (グループでは上に別に出すため) */
  hidePersonal?: boolean;
}

function RoomSettings({ roomId, currentRoom, isAdmin: isAdminProp, isSysAdmin: isSysAdminProp, selectRoom, personalOnly = false, hidePersonal = false }: RoomSettingsProps) {
  const isAdmin = isAdminProp && !personalOnly;
  const isSysAdmin = isSysAdminProp && !personalOnly;
  const [transcriptionEdit, setTranscriptionEdit] = useState<string>(currentRoom?.allow_member_transcription_edit ? 'member' : 'sender');
  const [messageEditPolicy, setMessageEditPolicy] = useState<string>(currentRoom?.message_edit_policy || 'none');
  // #405 Realtime 音声会話 (docs/08 §12)。★ 既定 false = 明示的に開けたルームだけ
  const [voiceConversation, setVoiceConversation] = useState<boolean>(!!currentRoom?.voice_conversation_enabled);
  // ★ #418 会話モードの道具。既定は全許可で、ここでは**外す**方を選ぶ (docs/08 §12.17)
  const [toolCatalog, setToolCatalog] = useState<{ tools: Array<{ name: string; description: string }>; default_denied: string[]; protected: string[] } | null>(null);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [toolsReload, setToolsReload] = useState(0);
  // ★ 外す道具 / 既定で外れているものを戻す道具。どちらも DB の列から来る
  const [deniedTools, setDeniedTools] = useState<string[]>(currentRoom?.voice_conversation_denied_tools || []);
  const [restoredTools, setRestoredTools] = useState<string[]>(currentRoom?.voice_conversation_tools || []);
  const [isAnnouncement, setIsAnnouncement] = useState(currentRoom?.is_announcement || false);
  const [continuousPlay, setContinuousPlay] = useState(() => localStorage.getItem('voiceContinuousPlay') === 'true');
  // ★ #700 吹き出しの中で直す (PC だけの試し、端末ごと・既定 OFF。docs/tealus_voice_ui_wireframe.md §7.1)
  const [inlineEdit, setInlineEdit] = useState(() => localStorage.getItem(INLINE_EDIT_KEY) === 'true');
  // #463 このルームの通知 (自分の分だけ)。既定は鳴らす
  const [pushMuted, setPushMuted] = useState<boolean>(!!currentRoom?.push_muted);
  // #463 機械の投稿の通知 (ルームの管理者が選ぶ)。既定は鳴らさない
  const [machinePush, setMachinePush] = useState<boolean>(!!currentRoom?.push_machine_posts);
  // ★ 12-22 LH の「外に出さない」の札 (docs/18 §4.9)。付け外しはシステム管理者だけ
  const [localOnly, setLocalOnly] = useState<boolean>(!!currentRoom?.ai_local_only);
  const [appUrls, setAppUrls] = useState<AppUrl[]>(currentRoom?.app_urls || []);
  // ★ 改善ループ 76 (#649 C): 部屋の中身 (別の部屋・保存後の新しい版) が変わったら、手元の一覧も合わせ直す。
  //   以前は開いたときの props から 1 回だけ取っていたので、古い一覧を作り替えて丸ごと上書きしえた
  const appUrlsRef = useRef<AppUrl[]>(currentRoom?.app_urls || []);
  const appSaveChain = useRef<Promise<boolean>>(Promise.resolve(true));
  useEffect(() => {
    const list = currentRoom?.app_urls || [];
    appUrlsRef.current = list; setAppUrls(list);
    const editingApp = editingAppRef.current;
    if (editingApp) {
      const at = list.findIndex((a) => a.url === editingApp.url && (a.title || '') === editingApp.title);
      if (at >= 0) setEditingAppIndex(at);
      // 自分の「更新」を保存している最中は、見出しが変わって見つからないのが当たり前 (終わったら更新の側が片づける)
      else if (!appFormBusy.current) { editingAppRef.current = null; setEditingAppIndex(null); setNewAppTitle(''); setNewAppUrl(''); setError('直していたアプリが変わったので、直すのをやめました。もう一度「編集」から始めてください'); }   // 直していたアプリが無くなった・ほかの人が変えた
    }
  }, [currentRoom?.id, currentRoom?.app_urls]);
  // ★ 構造改善 6-4 (2026-12-03): ほかの写しも同じく、部屋の中身が変わったら合わせ直す。
  //   以前は開いたときに 1 回だけ取っていたので、別の人・別の端末が変えても開いている画面は古い値のままだった
  useEffect(() => { setTranscriptionEdit(currentRoom?.allow_member_transcription_edit ? 'member' : 'sender'); }, [currentRoom?.id, currentRoom?.allow_member_transcription_edit]);
  useEffect(() => { setMessageEditPolicy(currentRoom?.message_edit_policy || 'none'); }, [currentRoom?.id, currentRoom?.message_edit_policy]);
  useEffect(() => { setVoiceConversation(!!currentRoom?.voice_conversation_enabled); }, [currentRoom?.id, currentRoom?.voice_conversation_enabled]);
  useEffect(() => { setDeniedTools(currentRoom?.voice_conversation_denied_tools || []); }, [currentRoom?.id, currentRoom?.voice_conversation_denied_tools]);
  useEffect(() => { setRestoredTools(currentRoom?.voice_conversation_tools || []); }, [currentRoom?.id, currentRoom?.voice_conversation_tools]);
  useEffect(() => { setIsAnnouncement(currentRoom?.is_announcement || false); }, [currentRoom?.id, currentRoom?.is_announcement]);
  useEffect(() => { setPushMuted(!!currentRoom?.push_muted); }, [currentRoom?.id, currentRoom?.push_muted]);
  useEffect(() => { setMachinePush(!!currentRoom?.push_machine_posts); }, [currentRoom?.id, currentRoom?.push_machine_posts]);
  useEffect(() => { setLocalOnly(!!currentRoom?.ai_local_only); }, [currentRoom?.id, currentRoom?.ai_local_only]);
  const [newAppTitle, setNewAppTitle] = useState('');
  const [newAppUrl, setNewAppUrl] = useState('');
  const [editingAppIndex, setEditingAppIndex] = useState<number | null>(null);
  // ★ 改善ループ 154: 「直す」を開いたときのアプリ (番号ではなく中身)。一覧が変わったら (✕ で消した・ほかの人が変えた) 番号を引き直す。
  //   以前は番号だけを覚えていて、直している途中に ✕ を押すと、「更新」が番号のずれた隣のアプリを書き換えた
  const editingAppRef = useRef<{ url: string; title: string } | null>(null);
  const [error, setError] = useState('');

  // --- エージェント設定 (#156) ---
  // ★ 1 対 1 で相手が機械 (AI) なら、本人にも応答モード・声を出す (2026-10-30 小野さん判断 A。本体は本人に許していた)。
  //   プロンプト (Light・Deep の指示) は管理者向けのまま (personalOnly では出さない)
  const dmWithBot = useRoomStore((s) => currentRoom?.type === 'direct' && s.members.some((m) => m.is_bot));
  // ★ 改善ループ 162: お客様は部屋の AI 設定に触れない (agent-server が 403 を返す。読みに行くと赤い文が出ていた)
  const guest = useAuthStore((s) => isGuest(s.user));
  const canEditAgent = !guest && (personalOnly ? dmWithBot : (currentRoom?.type === 'direct' || isAdmin));
  const canEditPrompts = canEditAgent && !personalOnly;
  // 読み上げる送り主の候補 = 部屋のメンバー (班かどうかは見分けない。2026-12-09)
  const roomMembers = useRoomStore((s) => s.members);
  // ★ 2026-09-26: 読み込んだ設定を丸ごと持つ。保存は「変えた項目だけ差し替え」
  //   (以前は 3 項目だけで上書きしていて、ダッシュボードで決めた tts_engine / tts_voice が消えた)
  const [agentSettings, setAgentSettings] = useState<AgentSettings>({ response_mode: 'auto', enabled: true });
  const [ttsOptions, setTtsOptions] = useState<TtsOptions | null>(null);
  const responseMode = agentSettings.response_mode || 'auto';
  const [lightPrompt, setLightPrompt] = useState('');
  const [claudeMd, setClaudeMd] = useState('');
  // ★ AI の設定を読めたか。読めていないまま保存すると、agent-server は丸ごと置き換えるので部屋の声 (tts_*) が消え、
  //   プロンプトは空で上書きされる (改善ループ 26 回目。管理画面は 21 回目に同じ形で止めた)
  const [agentLoaded, setAgentLoaded] = useState(false);
  const notLoaded = () => { showError('AI の設定を読み込めていないため保存できません。開き直してください'); return true; };

  const showError = (msg: string) => setError(msg);

  useEffect(() => {
    if (!canEditAgent || !roomId) return;
    setAgentLoaded(false);   // ★ 部屋を替えたら、新しい部屋の設定を読み終えるまで保存しない
    let cancelled = false;
    (async () => {
      try {
        const [s, lp, cm] = await Promise.all([
          api.getRoomAgentSettings(roomId),
          api.getRoomLightPrompt(roomId),
          api.getRoomClaudeMd(roomId),
        ]);
        if (cancelled) return;
        const settings = (s as { settings?: AgentSettings } | null)?.settings;
        setAgentSettings({ response_mode: 'auto', enabled: true, ...(settings || {}) });
        setLightPrompt(lp?.content || '');
        setClaudeMd(cm?.content || '');
        setAgentLoaded(true);
      } catch (err) {
        if (!cancelled) showError(err instanceof Error ? err.message : String(err));
      }
    })();
    // ★ 選択肢は別に取る (失敗しても他の設定は使える)
    api.getTtsOptions().then(o => { if (!cancelled) setTtsOptions(o); }).catch(() => {});
    return () => { cancelled = true; };
  }, [roomId, canEditAgent]);

  /**
   * ★ 変えた項目だけ送って保存する。undefined にした項目は消す (= 全体の設定に戻す)。
   * ★ 2026-12-03 (構造改善 6-5): 以前は読み込んだ全体を丸ごと上書き (PUT) していたので、開いている間に
   *   ダッシュボードなどで変えた項目を、後から保存したこちらが消した。今は変えた項目だけ重ねる (PATCH)
   */
  const saveAgentSettings = async (patch: Partial<AgentSettings>) => {
    if (!agentLoaded && notLoaded()) return;
    const next: AgentSettings = { ...agentSettings, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    setAgentSettings(next);
    const wire: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) wire[k] = v === undefined ? null : v;
    try {
      const r = await api.patchRoomAgentSettings(roomId, wire);
      if (r?.settings) setAgentSettings(r.settings as AgentSettings);   // ★ ほかの人の変更も入った全体で描き直す
    } catch (err) {
      // ★ 古い agent-server (PATCH を知らない) なら今までどおり丸ごと保存する (本体・画面を先に上げたとき)
      if ((err as { status?: number })?.status === 404) {
        try { await api.updateRoomAgentSettings(roomId, next); return; } catch (e2) { err = e2; }
      }
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResponseModeChange = (value: string) => saveAgentSettings({ response_mode: value });

  const handleLightPromptBlur = async () => {
    if (!agentLoaded && notLoaded()) return;
    try {
      await api.updateRoomLightPrompt(roomId, lightPrompt);
    } catch (err) { showError(err instanceof Error ? err.message : String(err)); }
  };

  const handleClaudeMdBlur = async () => {
    if (!agentLoaded && notLoaded()) return;
    try {
      await api.updateRoomClaudeMd(roomId, claudeMd);
    } catch (err) { showError(err instanceof Error ? err.message : String(err)); }
  };

  // --- 個人設定 ---
  const handleToggleContinuousPlay = () => {
    const newValue = !continuousPlay;
    setContinuousPlay(newValue);
    localStorage.setItem('voiceContinuousPlay', String(newValue));
  };

  const handleToggleInlineEdit = () => {
    const next = !inlineEdit;
    setInlineEdit(next);
    localStorage.setItem(INLINE_EDIT_KEY, String(next));
  };

  const handleTogglePushMuted = async () => {
    const next = !pushMuted;
    setPushMuted(next);
    try {
      await api.setRoomNotification(roomId, next);
      await selectRoom(roomId);   // ★ 開き直したときに古い設定が出ないよう、手元のルーム情報も取り直す
      // ★ 画面の中の音は部屋の一覧の設定を見る (2026-10-08)。取り直さないと次に一覧を読むまで鳴り続ける
      await useRoomStore.getState().fetchRooms();
    } catch {
      setPushMuted(!next);
      showError('通知の設定を保存できませんでした');
    }
  };

  /**
   * 部屋の設定を 1 つ保存して、手元の部屋の情報を取り直す。成功したら onSaved で画面の値を変える。
   * ★ リファクタリングループ 25 (12-01): 「updateRoom → 画面の値 → selectRoom → 失敗は理由を出す」が 7 か所に写されていた。
   * @returns 保存できたか
   */
  const patchRoom = async (patch: Partial<Room>, onSaved?: () => void): Promise<boolean> => {
    try {
      await api.updateRoom(roomId, patch);
      onSaved?.();
    } catch (err) { showError(errorText(err)); return false; }
    // 保存はできている。取り直しの失敗で「保存できなかった」扱いにしない (selectRoom は今は投げないが、投げる物を渡されても戻さない)
    try { await selectRoom(roomId); } catch { /* 開き直せば読み直す */ }
    return true;
  };

  // --- ルーム設定（管理者） ---
  const handleTranscriptionEditChange = (value: string) =>
    patchRoom({ allow_member_transcription_edit: value === 'member' }, () => setTranscriptionEdit(value));

  /**
   * #405 会話モードの可否 (docs/08 §4.1)。★ 全ルーム解放にしない根拠は §4 の理由② ——
   * 会話モードは未知の失敗をするので、壊れたときにその 1 ルームで止まる方がよい。
   */
  /**
   * ★ #418 そのルームで使える道具の一覧を取りに行く (docs/08 §12.17)。
   *
   * ★★ MCP を起こすので数秒〜数十秒かかる。**開いているルームでだけ**呼ぶ
   *   (開いていないルームのために MCP を温めない)。
   * ★ 副次効果として、設定画面を開くと次の会話の接続が速くなる。
   */
  useEffect(() => {
    if (!isAdmin || !roomId || !voiceConversation) return;
    let cancelled = false;
    setToolsLoading(true);
    setToolsError(null);
    (async () => {
      try {
        const c = await api.getVoiceChatTools(roomId);
        if (!cancelled) setToolCatalog(c);
      } catch (err) {
        if (!cancelled) setToolsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setToolsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [roomId, isAdmin, voiceConversation, toolsReload]);

  /**
   * ★ チェックを切り替える。**checked = 許可**。
   *   既定で外れているもの (消す系) は「戻す」側の配列へ、それ以外は「外す」側の配列へ入れる。
   */
  const handleToolToggle = async (name: string, nowAllowed: boolean) => {
    const isDefaultDenied = (toolCatalog?.default_denied || []).includes(name);
    const nextDenied = isDefaultDenied
      ? deniedTools
      : nowAllowed ? deniedTools.filter((t) => t !== name) : [...deniedTools, name];
    const nextRestored = isDefaultDenied
      ? nowAllowed ? [...restoredTools, name] : restoredTools.filter((t) => t !== name)
      : restoredTools;

    // チェックはすぐ動かす (保存に数百 ms かかる)。★ リファクタリングループ 25: 保存に失敗したら元に戻す (以前は画面だけ外れたまま残った)
    // 戻すのは押した 1 つだけ (丸ごと前の配列に戻すと、続けて押した別の道具の切り替えまで画面から消える)
    const wasDenied = deniedTools.includes(name);
    const wasRestored = restoredTools.includes(name);
    const putBack = (list: string[], had: boolean) => (had ? (list.includes(name) ? list : [...list, name]) : list.filter((t) => t !== name));
    setDeniedTools(nextDenied);
    setRestoredTools(nextRestored);
    if (!(await patchRoom({ voice_conversation_denied_tools: nextDenied, voice_conversation_tools: nextRestored }))) {
      setDeniedTools((cur) => putBack(cur, wasDenied));
      setRestoredTools((cur) => putBack(cur, wasRestored));
    }
  };

  // #463 機械 (is_bot) の投稿でも通知を鳴らすか。★ 各自のオフ (個人設定) がこれより優先する
  const handleMachinePushChange = (value: string) =>
    patchRoom({ push_machine_posts: value === 'on' }, () => setMachinePush(value === 'on'));

  const handleVoiceConversationChange = (value: string) =>
    patchRoom({ voice_conversation_enabled: value === 'on' }, () => setVoiceConversation(value === 'on'));

  /**
   * ★ このルームの MCP の道具を、名指しで会話モードに出す (#405)。
   * ★★ ここに置くのは requireRoomAdmin で守られているから。room_settings.json 側は
   *   認証のみで誰でも書けるので、`execute_sql` の許可を置くと危ない。
   * ★ 道具の名前は agent-server のログに出る (会話を開くと「未許可: ...」で列挙される)。
   */

  const handleMessageEditChange = (value: string) =>
    patchRoom({ message_edit_policy: value as Room['message_edit_policy'] }, () => setMessageEditPolicy(value));

  // --- アプリパネル ---
  // ★ 改善ループ 76 (#649 C): 7 本の手続きの作り替えを editAppUrls 1 つにした (テストあり)。
  //   保存は 1 か所 (saveApps)。作り替えの元は「今の部屋の中身」に合わせ直した手元の一覧 (下の effect)
  // ★ 改善ループ 149: 保存は 1 本ずつ順に流し、作り替えの元は「最後に保存できた一覧」(appUrlsRef)。
  //   以前は前の保存が終わる前に次を押すと、古い一覧から作り直して丸ごと上書きした
  //   (「自動で開く」を入れてすぐ「画面をONに保つ」を入れると、先のチェックが黙って外れた)
  // ★ 改善ループ 152: 番号で指す操作は、押したときにその番号にあったアプリ (URL と見出し) を覚えておき、順番が来たときに
  //   同じアプリでなければ何もしない。保存を順に流すようにしたあと、「✕」を続けて 2 回押すと 2 つ目が詰まった後の同じ番号に当たって
  //   隣のアプリまで消え、「✕」のすぐ後のチェックは 1 つ下のアプリに効いていた (149 の直しが作った穴)
  const saveApps = (action: AppUrlsAction): Promise<boolean> => {
    const target = 'index' in action ? appUrlsRef.current[action.index] : undefined;
    const run = async (): Promise<boolean> => {
      if ('index' in action) {
        const now = appUrlsRef.current[action.index];
        if (!target || !now || now.url !== target.url || now.title !== target.title) return false;   // 一覧が変わった。別のアプリには触らない
      }
      let updated: AppUrl[];
      try { updated = editAppUrls(appUrlsRef.current, action); } catch (err) { showError(errorText(err)); return false; }
      return patchRoom({ app_urls: updated }, () => { appUrlsRef.current = updated; setAppUrls(updated); });
    };
    const p = appSaveChain.current.then(run, run);
    appSaveChain.current = p.catch(() => false);
    return p;
  };

  const handleToggleAutoOpen = (index: number) => saveApps({ kind: 'toggle', index, field: 'auto_open' });
  const handleToggleWakeLock = (index: number) => saveApps({ kind: 'toggle', index, field: 'wake_lock' });
  // #607 開くときに Tealus の通行証を添える (docs/11)。★ 相手側と取り決めがあるサイトにだけ効く
  const handleTogglePass = (index: number) => saveApps({ kind: 'toggle', index, field: 'pass' });
  // ★ 改善ループ 148: 分割のつまみは、動かしている間は手元の数字だけを変え、離したとき (指・マウス・キー・フォーカスが外れた) に 1 回保存する。
  //   以前は動くたびに保存し、1 秒に 41 回の保存で同じ人の全部の窓が部屋を取り直していた (届く順が入れ替わると古い値で終わる)
  const [ratioDraft, setRatioDraft] = useState<{ index: number; ratio: string } | null>(null);
  const commitRatio = () => {
    if (!ratioDraft) return;
    const d = ratioDraft;
    // 離したあとの blur など、同じ値の 2 回目は送らない。
    // ★ 改善ループ 151: 比べるのは「送った値」。以前は保存中の 2 回目を値を見ずに捨てていて、保存の途中に動かして離した値
    //   (矢印キーの連打など) が、画面には出たまま保存されなかった。保存は 1 本ずつ順に流れるので、違う値は続けて送ってよい
    const sent = ratioSent.current;
    if (sent && sent.index === d.index && sent.ratio === d.ratio) return;
    ratioSent.current = { index: d.index, ratio: d.ratio };
    // 保存が終わるまで手元の数字を残す (先に消すと、つまみが一瞬前の位置へ戻って見えた。改善ループ 149)
    void saveApps({ kind: 'ratio', index: d.index, ratio: d.ratio }).finally(() => {
      if (ratioSent.current?.index === d.index && ratioSent.current.ratio === d.ratio) ratioSent.current = null;
      setRatioDraft((cur) => (cur === d ? null : cur));
    });
  };
  const ratioSent = useRef<{ index: number; ratio: string } | null>(null);

  // ★ 改善ループ 152: 足す・直すは、保存が終わるまで 2 回目を受けない (入力欄は保存が済むまで残るので、続けて押すと同じアプリが 2 つ入った)
  const appFormBusy = useRef(false);
  const handleAddApp = async () => {
    if (!newAppTitle.trim() || !newAppUrl.trim() || appFormBusy.current) return;
    appFormBusy.current = true;
    try {
      if (await saveApps({ kind: 'add', title: newAppTitle, url: newAppUrl })) {
        setNewAppTitle('');
        setNewAppUrl('');
      }
    } finally { appFormBusy.current = false; }
  };

  const handleUpdateApp = async () => {
    if (editingAppIndex === null || !newAppTitle.trim() || !newAppUrl.trim() || appFormBusy.current) return;
    appFormBusy.current = true;
    try {
      if (await saveApps({ kind: 'update', index: editingAppIndex, title: newAppTitle, url: newAppUrl })) {
        setNewAppTitle('');
        setNewAppUrl('');
        editingAppRef.current = null;
        setEditingAppIndex(null);
      }
    } finally { appFormBusy.current = false; }
  };

  const handleEditApp = (index: number) => {
    setNewAppTitle(appUrls[index].title || '');
    setNewAppUrl(appUrls[index].url);
    editingAppRef.current = { url: appUrls[index].url, title: appUrls[index].title || '' };
    setEditingAppIndex(index);
  };

  const handleRemoveApp = (index: number) => saveApps({ kind: 'remove', index });

  // --- システム設定 ---
  const handleToggleAnnouncement = () =>
    patchRoom({ is_announcement: !isAnnouncement }, () => setIsAnnouncement(!isAnnouncement));

  // ★ 保存できてから変える (失敗したら今の状態のまま = 外れたように見せない)
  const handleToggleLocalOnly = () => {
    const next = !localOnly;
    return patchRoom({ ai_local_only: next }, () => setLocalOnly(next));
  };

  return (
    <>
      {error && <div className="member-error">{error}</div>}

      {/* ★ 12-22 docs/18 §4.9「部屋のメンバーには印が見える」。切り替えはシステム管理者だけ (下のシステム設定) */}
      {localOnly && !isSysAdmin && (
        <div className="room-settings-section" data-testid="local-only-member">
          <p className="room-setting-note">
            この部屋は「外に出さない」部屋です。アシスタントは社内の手元の AI だけで答えます。守るのはアシスタントの応答だけです。音声の文字起こし・整形、会話モード、読み上げ、リンクのプレビュー、@cc- の班への便は今までどおり外へ出ます。/deep・%部屋名・Web 検索は使えません。
          </p>
        </div>
      )}

      {!hidePersonal && <div className="room-settings-section">
        <h3>個人設定</h3>
        <label className="room-setting-toggle">
          <input type="checkbox" checked={continuousPlay} onChange={handleToggleContinuousPlay} />
          <span>音声の連続再生</span>
        </label>
        {isDesktopPointer() && (
          <label className="room-setting-toggle">
            <input type="checkbox" checked={inlineEdit} onChange={handleToggleInlineEdit} />
            <span>吹き出しの中で直す (PC・この端末だけ)</span>
          </label>
        )}
        <label className="room-setting-toggle">
          <input type="checkbox" checked={!pushMuted} onChange={handleTogglePushMuted} aria-label="このルームの通知" />
          <span>このルームの通知</span>
        </label>
      </div>}

      {isAdmin && (
        <div className="room-settings-section">
          <h3>ルーム設定（管理者）</h3>
          <div className="room-setting-select">
            <label>文字起こし編集</label>
            <select value={transcriptionEdit} onChange={e => handleTranscriptionEditChange(e.target.value)}>
              <option value="sender">送信者のみ</option>
              <option value="member">メンバー全員</option>
            </select>
          </div>
          <div className="room-setting-select">
            <label htmlFor="room-machine-push">機械の投稿の通知</label>
            <select id="room-machine-push" value={machinePush ? 'on' : 'off'} onChange={e => handleMachinePushChange(e.target.value)}>
              <option value="off">鳴らさない</option>
              <option value="on">鳴らす</option>
            </select>
          </div>
          <div className="room-setting-select">
            <label>AI と音声で話す</label>
            <select value={voiceConversation ? 'on' : 'off'} onChange={e => handleVoiceConversationChange(e.target.value)}>
              <option value="off">開かない</option>
              <option value="on">このルームで開く</option>
            </select>
          </div>
          {voiceConversation && (
            <div className="voice-tools">
              <label className="voice-tools-label">会話で使える道具</label>
              {/*
                ★ #418 既定は全許可。ここでは**外す**方を選ぶ (docs/08 §12.17)。
                ★★ 消す系 5 つは既定で外れており、戻すとそのルームの設定ファイルまで
                   書き換えられるようになるので、警告をここに置く。
              */}
              {toolsLoading && (
                <p className="voice-tools-note">道具の一覧を取得しています…（初回は数十秒かかることがあります）</p>
              )}
              {toolsError && (
                <p className="voice-tools-error">
                  一覧を取得できませんでした: {toolsError}
                  <button type="button" onClick={() => setToolsReload((n) => n + 1)}>やり直す</button>
                </p>
              )}
              {toolCatalog && !toolsLoading && (() => {
                // ★ #514 見出しの数と一覧のチェックは同じ判定から出す (食い違わないように)
                const isEnabled = (name: string) => toolCatalog.protected.includes(name)
                  ? true
                  : toolCatalog.default_denied.includes(name)
                    ? restoredTools.includes(name)
                    : !deniedTools.includes(name);
                const off = toolCatalog.tools.map((t) => t.name).filter((n) => !isEnabled(n));
                const total = toolCatalog.tools.length;
                return (
                // ★ #514 一度決めたらめったに触らないので普段は畳む (1 ルーム約 36 個で設定画面が縦に伸びていた)。
                //   畳んでいても、使える数と外している道具が見出しで分かるようにする
                <details className="voice-tools-details">
                  <summary className="voice-tools-summary">
                    {total - off.length} / {total} 個
                    {off.length === 0
                      ? '（すべて使える）'
                      : `（外している: ${off[0]}${off.length > 1 ? ` ほか ${off.length - 1} 個` : ''}）`}
                  </summary>
                  <p className="voice-tools-note">
                    チェックを外すと、このルームの会話では使えなくなります。
                    ★ 消す系は既定で外れています（戻すと<strong>このルームの設定ファイルも書き換えられます</strong>）。
                  </p>
                  {toolCatalog.tools.map((t) => {
                    const isProtected = toolCatalog.protected.includes(t.name);
                    const isDefaultDenied = toolCatalog.default_denied.includes(t.name);
                    const checked = isEnabled(t.name);
                    return (
                      <label key={t.name} className="voice-tool-item">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isProtected}
                          aria-label={`${t.name} — ${t.description}`}
                          onChange={() => handleToolToggle(t.name, !checked)}
                        />
                        <span className="voice-tool-name">{t.name}</span>
                        <span className="voice-tool-desc">
                          {t.description}
                          {isProtected && '（昇格に必要なので外せません）'}
                          {isDefaultDenied && '（既定で外れています）'}
                        </span>
                      </label>
                    );
                  })}
                </details>
                );
              })()}
            </div>
          )}
          <div className="room-setting-select">
            <label>メッセージ編集</label>
            <select value={messageEditPolicy} onChange={e => handleMessageEditChange(e.target.value)}>
              <option value="none">無効</option>
              <option value="sender">送信者のみ</option>
              <option value="member">メンバー全員</option>
            </select>
          </div>

          <h4 className="room-settings-sub">アプリパネル</h4>
          {appUrls.map((app, i) => (
            <div key={i} className="app-url-item">
              <div className="app-url-info">
                <span className="app-url-title">{app.title}</span>
                <span className="app-url-url">{app.url}</span>
                <div className="app-url-ratio">
                  <label>分割: {ratioDraft?.index === i ? ratioDraft.ratio : (app.ratio || 50)}%</label>
                  <input type="range" min="20" max="80" value={ratioDraft?.index === i ? ratioDraft.ratio : (app.ratio || 50)}
                    onChange={e => setRatioDraft({ index: i, ratio: e.target.value })}
                    onPointerUp={commitRatio} onTouchEnd={commitRatio} onKeyUp={commitRatio} onBlur={commitRatio} />
                </div>
                <label className="app-url-auto-open">
                  <input type="checkbox" checked={app.auto_open || false} onChange={() => handleToggleAutoOpen(i)} />
                  <span>自動で開く</span>
                </label>
                <label className="app-url-auto-open">
                  <input type="checkbox" checked={app.wake_lock || false} onChange={() => handleToggleWakeLock(i)} />
                  <span>画面をONに保つ</span>
                </label>
                {/* ★ 改善ループ 143: 新しく付けられるのはシステム管理者だけ (docs/11 §5.1)。他の人には押せない形で出す (押すと 403 だった)。
                    付いているものを外すのは誰でもできる */}
                <label className="app-url-auto-open" title={!isSysAdmin && !app.pass ? '通行証を付けられるのはシステム管理者だけです' : '相手のサイトと取り決めがあるときだけ効きます。メンバーはパスワードなしで開けます'}>
                  <input type="checkbox" checked={app.pass || false} disabled={!isSysAdmin && !app.pass} onChange={() => handleTogglePass(i)} />
                  <span>Tealus の通行証を添える</span>
                </label>
              </div>
              <div className="app-url-actions">
                <button className="app-url-edit" onClick={() => handleEditApp(i)}>編集</button>
                <button className="app-url-remove" onClick={() => handleRemoveApp(i)} title="削除" aria-label="削除">✕</button>
              </div>
            </div>
          ))}
          <div className="app-url-add">
            <input type="text" placeholder="タイトル" value={newAppTitle} onChange={e => setNewAppTitle(e.target.value)} />
            <input type="url" placeholder="URL" value={newAppUrl} onChange={e => setNewAppUrl(e.target.value)} />
            {editingAppIndex !== null ? (
              <>
                <button className="app-url-add-btn" onClick={handleUpdateApp} disabled={!newAppTitle.trim() || !newAppUrl.trim()}>更新</button>
                <button className="app-url-cancel-btn" onClick={() => { editingAppRef.current = null; setEditingAppIndex(null); setNewAppTitle(''); setNewAppUrl(''); }}>取消</button>
              </>
            ) : (
              <button className="app-url-add-btn" onClick={handleAddApp} disabled={!newAppTitle.trim() || !newAppUrl.trim()}>追加</button>
            )}
          </div>
        </div>
      )}

      {isSysAdmin && (
        <div className="room-settings-section">
          <h3>システム設定</h3>
          <label className="room-setting-toggle">
            <input type="checkbox" checked={isAnnouncement} onChange={handleToggleAnnouncement} />
            <span>ホーム画面にお知らせとして表示</span>
          </label>
          <label className="room-setting-toggle">
            <input type="checkbox" checked={localOnly} onChange={handleToggleLocalOnly} aria-label="外に出さない (アシスタントは手元の AI だけで答える)" />
            <span>外に出さない (アシスタントは手元の AI だけで答える)</span>
          </label>
          {/* ★ 12-22 監査 30 周目: 守る範囲を付ける人に見える文で (title はスマホで出ない)。docs/18 §4.9 の「守らない」 */}
          <p className="room-setting-note" data-testid="local-only-note">
            守るのはアシスタントの応答だけです。音声の文字起こし・整形、会話モード、読み上げ、リンクのプレビュー、@cc- の班への便は今までどおり外へ出ます。/deep・%部屋名・Web 検索は使えません。
          </p>
        </div>
      )}

      {canEditAgent && (
        <div className="room-settings-section">
          <h3>エージェント設定</h3>
          <div className="room-setting-select">
            <label htmlFor="agent-response-mode">応答モード</label>
            <select
              id="agent-response-mode"
              value={responseMode}
              onChange={e => handleResponseModeChange(e.target.value)}
            >
              <option value="auto">自動</option>
              <option value="all">全メッセージ</option>
              <option value="mention">メンション時のみ</option>
              <option value="off">停止</option>
            </select>
          </div>
          {(() => {
            // ★ 2026-09-26: 読み上げエンジン (Aivis / OpenAI / Gemini) と声。ダッシュボードと同じ決め方
            const opts = ttsOptions;
            const defaultLabel = opts?.engines.find(e => e.id === opts.default_engine)?.label ?? 'サーバーの設定';
            const engine = agentSettings.tts_engine || opts?.default_engine || '';
            const voices = (opts && engine && opts.voices[engine]) || [];
            // ★ Aivis の声は tts_model_uuid、OpenAI / Gemini は tts_voice (既存の Aivis の設定を生かす)
            const voiceKey = engine === 'aivis' ? 'tts_model_uuid' : 'tts_voice';
            const voiceValue = String((engine === 'aivis' ? agentSettings.tts_model_uuid : agentSettings.tts_voice) || '');
            return (
              <>
                {opts && !opts.room_override_effective && (
                  <p className="room-setting-note">全体の設定が「{opts.global_provider}」のため、ここでの選択は効きません (端末の声で読みます)</p>
                )}
                <div className="room-setting-select">
                  <label htmlFor="agent-tts-engine">読み上げエンジン</label>
                  <select
                    id="agent-tts-engine"
                    value={agentSettings.tts_engine || ''}
                    disabled={!opts}
                    onChange={e => saveAgentSettings({ tts_engine: e.target.value || undefined })}
                  >
                    <option value="">デフォルト（{defaultLabel}）</option>
                    {opts?.engines.map(e => (
                      <option key={e.id} value={e.id} disabled={!e.available}>{e.label}{e.available ? '' : '（鍵が未設定）'}</option>
                    ))}
                  </select>
                </div>
                <div className="room-setting-select">
                  <label htmlFor="agent-tts-voice">声</label>
                  <select
                    id="agent-tts-voice"
                    value={voiceValue}
                    disabled={!opts}
                    onChange={e => saveAgentSettings({ [voiceKey]: e.target.value || undefined })}
                  >
                    <option value="">デフォルト（サーバーの設定）</option>
                    {voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                  </select>
                </div>
                {!personalOnly && roomMembers.length > 0 && (() => {
                  // ★ 2026-12-09 (docs/07 §3.4): 選んだ送り主の文字の投稿を、アシスタントの返事と同じ声で読む。
                  //   もう部屋にいない人の id は消さずに残す (並びの先頭側に置いたまま)
                  const chosen = Array.isArray(agentSettings.tts_read_senders) ? agentSettings.tts_read_senders : [];
                  const toggle = (id: string) => {
                    const next = chosen.includes(id) ? chosen.filter(x => x !== id) : [...chosen, id];
                    saveAgentSettings({ tts_read_senders: next.length > 0 ? next : undefined });
                  };
                  const count = roomMembers.filter(m => chosen.includes(m.user_id)).length;
                  return (
                    <details className="room-setting-readers">
                      <summary>読み上げる送り主{count > 0 ? `（${count} 人）` : '（アシスタントだけ）'}</summary>
                      <p className="room-setting-readers-hint">選んだ人の投稿を、届いたときに読み上げます。アシスタントの返事は選ばなくても読みます。鳴るのは、プロフィールで読み上げを ON にしている端末だけです。</p>
                      {roomMembers.map(m => (
                        <label key={m.user_id} className="room-setting-toggle">
                          <input
                            type="checkbox"
                            checked={chosen.includes(m.user_id)}
                            onChange={() => toggle(m.user_id)}
                            aria-label={`${m.display_name} の投稿を読み上げる`}
                          />
                          <span>{m.display_name}</span>
                        </label>
                      ))}
                    </details>
                  );
                })()}
              </>
            );
          })()}
          {canEditPrompts && (<>
          <PromptField
            id="agent-light-prompt"
            label="Light Agent プロンプト"
            value={lightPrompt}
            onChange={setLightPrompt}
            onBlur={handleLightPromptBlur}
            placeholder="このルームでの Light Agent の振る舞いを記述 (空欄でデフォルト)"
          />
          <PromptField
            id="agent-deep-prompt"
            label="Deep Agent プロンプト"
            value={claudeMd}
            onChange={setClaudeMd}
            onBlur={handleClaudeMdBlur}
            placeholder="このルームでの Deep Agent の振る舞いを記述 (空欄でデフォルト)"
          />
          </>)}
        </div>
      )}
    </>
  );
}

/**
 * #514 プロンプトの入力欄 (畳める)。一度決めたらめったに触らないので普段は畳み、見出しで中身の有無を見せる。
 * ★ 開いたら中身に合わせて大きく取る (以前は 6 行の窓で 23 行の文を読み書きしていた)。上限は CSS (60vh)
 * ★ 保存は今までどおり入力欄から離れたとき。見出しを押して畳むときも、先に入力欄から離れるので保存される
 */
function PromptField({ id, label, value, onChange, onBlur, placeholder }: {
  id: string; label: string; value: string;
  onChange: (v: string) => void; onBlur: () => void; placeholder: string;
}) {
  const lines = value ? value.split('\n').length : 0;
  const first = value.split('\n').find((l) => l.trim()) ?? '';
  return (
    <details className="prompt-details room-setting-textarea">
      <summary className="prompt-summary">
        <span className="prompt-summary-title">{label}</span>
        <span className="prompt-summary-state">
          {value.trim()
            ? `${value.length} 文字・${lines} 行 —「${first.length > 24 ? `${first.slice(0, 24)}…` : first}」`
            : '未設定（既定の振る舞い）'}
        </span>
      </summary>
      <textarea
        id={id}
        aria-label={label}
        value={value}
        onChange={e => onChange(e.target.value)}
        onBlur={onBlur}
        rows={Math.max(6, lines + 1)}
        placeholder={placeholder}
      />
    </details>
  );
}

export default RoomSettings;
