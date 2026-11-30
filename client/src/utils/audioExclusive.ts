/**
 * 音声の同時再生を抑制する「合図」の規約 (#380)。
 *
 * ★ これは再生バーの機能ではない。**window に流れるイベントの規約**で、
 *   規約さえ守れば 手作りの再生バーでも 標準の <audio controls> でも参加できる。
 *   #376 で標準バーを足したとき、参加させることを考えていなかったのが元の穴。
 *
 * 既存の受け手 (名前を変えない):
 *   - `VoiceBubble`            … `voice:started` で自分以外なら停止
 *   - `useVoiceContinuousPlay` … `voice:started` で Wake Lock 取得 /
 *                                `voice:stop-continuous` で解放
 *
 * ★★ したがって「参加する」= Wake Lock の取得/解放にも参加するということ。
 *   音が鳴っている間だけ画面を保つ、という既存の振る舞いに乗る。
 */

/** 再生開始の合図。detail.messageId は **再生単位で一意** なら何でもよい (media id 可) */
export const VOICE_STARTED = 'voice:started';
/** 連続再生の終了 = Wake Lock 解放の合図 */
export const VOICE_STOP_CONTINUOUS = 'voice:stop-continuous';

/** 自分が再生を始めたことを知らせる (他の再生は止まる / Wake Lock が取られる) */
export function notifyAudioStarted(id: string): void {
  window.dispatchEvent(new CustomEvent(VOICE_STARTED, { detail: { messageId: id } }));
}

/**
 * 自分の意思で止めたことを知らせる (Wake Lock 解放)。
 *
 * ★ 「他に止められた」ときに呼んではいけない —— 直前に相手が取った Wake Lock を
 *   解放してしまう。呼び出し側は理由を区別すること (useExclusiveAudio が担当)。
 */
export function notifyAudioStopped(): void {
  window.dispatchEvent(new CustomEvent(VOICE_STOP_CONTINUOUS));
}

/**
 * ★ 音声を「掴んでいる」もの (#413)。会話モードのように **1 回の再生ではなく続くもの**が使う。
 *
 * ★★ 規約そのものは「**後から始まった方が勝つ**」形で、それは再生には正しい。
 *   だが会話は続いているセッションなので、**あとから来た読み上げに譲って止まるのは逆**。
 *   → 掴んでいる間は、**自動の読み上げの方が始まらない** (判断は鳴らす側が持つ)。
 */
// ★ 改善ループ 140: 掴むものが増えた (会話モード・録音・通話)。1 つしか持てないと、通話中に録音して終えたら通話の掴みまで外れた
const heldBy = new Set<string>();

/** 掴む。開始の合図も流すので、他の再生はこれまでどおり止まる */
export function holdAudio(id: string): void {
  heldBy.add(id);
  notifyAudioStarted(id);
}

/** 離す。★ 掴んだ本人だけが離せる (別のものの終了で、続いている会話の掴みを外さない) */
export function releaseAudio(id: string): void {
  if (!heldBy.delete(id)) return;
  if (heldBy.size === 0) notifyAudioStopped();
}

/** いま誰かが掴んでいるか。★ 自動で鳴らす側は、始める前にこれを見る */
export function isAudioHeld(): boolean {
  return heldBy.size > 0;
}

/**
 * 自分の再生が終わった・手で止めたときに呼ぶ。誰も掴んでいなければ画面の点灯を離す (Wake Lock 解放の合図)。
 * ★ 通話・会話モード・録音が掴んでいる間は離さない (改善ループ 146)。
 * ★ リファクタリングループ 5 (11-30): 以前は呼び出し側 10 か所が `if (!isAudioHeld()) notifyAudioStopped()` を写していた
 *   (改善ループ 141〜147 で 1 か所ずつ足した)。★ 「他に止められた」ときは呼ばない (notifyAudioStopped と同じ)
 */
export function releaseScreenIfFree(): void {
  if (!isAudioHeld()) notifyAudioStopped();
}

/**
 * 他の音声が始まったら通知を受ける。
 * @returns 購読解除関数
 */
export function subscribeAudioStarted(selfId: string, onOtherStarted: () => void): () => void {
  const handler = (e: Event) => {
    const id = (e as CustomEvent<{ messageId?: string }>).detail?.messageId;
    if (id !== selfId) onOtherStarted();
  };
  window.addEventListener(VOICE_STARTED, handler);
  return () => window.removeEventListener(VOICE_STARTED, handler);
}

/** シーク要求の合図 (2026-08-29)。通話履歴の時刻タグから再生位置を動かすために足した */
export const VOICE_SEEK = 'voice:seek';

/**
 * シーク要求。**絶対位置 `{to}` と 相対 `{by}` の 2 通り**。
 *
 * ★ 相対を「送る側で currentTime を読んで足す」形にしない。currentTime を知っているのは
 *   **要素を持っている受け手**で、送る側 (チップの並び) は知らない。計算は受け手に置く。
 */
export type SeekRequest = { to: number } | { by: number };

/** 指定の再生単位へシークを頼む (id は notifyAudioStarted と同じ規約 = media id 可) */
export function requestAudioSeek(id: string, req: SeekRequest): void {
  window.dispatchEvent(new CustomEvent(VOICE_SEEK, { detail: { messageId: id, req } }));
}

/**
 * 自分宛のシーク要求を受け取る。
 * ★ 1 メッセージに音声が 2 つ付くことがあるので、**自分宛だけ**を通す。
 * @returns 購読解除関数
 */
export function subscribeAudioSeek(selfId: string, onSeek: (req: SeekRequest) => void): () => void {
  const handler = (e: Event) => {
    const d = (e as CustomEvent<{ messageId?: string; req?: SeekRequest }>).detail;
    if (d?.messageId !== selfId || !d.req) return;
    onSeek(d.req);
  };
  window.addEventListener(VOICE_SEEK, handler);
  return () => window.removeEventListener(VOICE_SEEK, handler);
}

/**
 * 再生 / 一時停止の要求 (2026-10-15)。通話履歴の編集画面の Ctrl+Space から呼ぶ。
 * ★ 編集画面は差し込まれた再生バー (MediaAudio) の要素を持たないので、シークと同じく ID 宛の合図で頼む。
 *   受けるのは要素を持つ useExclusiveAudio
 */
export const VOICE_TOGGLE = 'voice:toggle';

export function requestAudioToggle(id: string): void {
  window.dispatchEvent(new CustomEvent(VOICE_TOGGLE, { detail: { messageId: id } }));
}

/** 自分宛の再生 / 一時停止の要求を受け取る。@returns 購読解除関数 */
export function subscribeAudioToggle(selfId: string, onToggle: () => void): () => void {
  const handler = (e: Event) => {
    if ((e as CustomEvent<{ messageId?: string }>).detail?.messageId !== selfId) return;
    onToggle();
  };
  window.addEventListener(VOICE_TOGGLE, handler);
  return () => window.removeEventListener(VOICE_TOGGLE, handler);
}

/**
 * 音声メッセージ宛の合図 (リファクタリングループ 33、12-01)。以前は VoiceBubble・useContextMenuItems・useVoiceContinuousPlay が
 * 'voice:ended' などの文字列を直書きし、受ける側は detail を ? なしで読んでいた (ほかの合図は ID 宛の部品で送り受けしている)。
 * - ended   … 聞き終わった (連続再生が次を選ぶ)
 * - play    … この音声を鳴らして (連続再生の 2 本目以降)
 * - edit    … 文字起こしの手直しを開いて (メニューから)
 * - history … 文字起こしの履歴を開いて (メニューから)
 */
export const VOICE_ENDED = 'voice:ended';
export const VOICE_PLAY = 'voice:play';
export const VOICE_EDIT = 'voice:edit';
export const VOICE_HISTORY = 'voice:history';
export type VoiceMessageEvent = typeof VOICE_ENDED | typeof VOICE_PLAY | typeof VOICE_EDIT | typeof VOICE_HISTORY;

/** 音声メッセージ宛の合図を出す */
export function notifyVoiceMessage(event: VoiceMessageEvent, messageId: string): void {
  window.dispatchEvent(new CustomEvent(event, { detail: { messageId } }));
}

/** 音声メッセージ宛の合図を受ける (どの音声宛かを渡す)。detail の無い合図・ID が文字でない合図は無視する。@returns 購読解除関数 */
export function onVoiceMessage(event: VoiceMessageEvent, handler: (messageId: string) => void): () => void {
  const listener = (e: Event) => {
    const id = (e as CustomEvent<{ messageId?: string }>).detail?.messageId;
    if (typeof id === 'string') handler(id);
  };
  window.addEventListener(event, listener);
  return () => window.removeEventListener(event, listener);
}
