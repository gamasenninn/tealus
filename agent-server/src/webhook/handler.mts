/**
 * Webhookイベントハンドラ
 * 無限ループ防止 + DM/グループ判定
 */
import { logger } from '../lib/logger.mts';
import { ensureBotInRoom } from '../lib/botRoomMembership.mts';
import { dispatch } from './dispatcher.mts';
import * as botApi from '../lib/botApi.mts';
import * as inflightRooms from './inflightRooms.mts';
import * as botSendThrottle from '../lib/botSendThrottle.mts';
import type { UnroutedAddressHint } from './ccQueue.mts';
import { extractCcProjects, findDroppedCcMentions, detectUnroutedAddressHint, appendCcEvent, shouldSkipCcSender, loadSkipSenderIds, emitCcAck, getCcQueueDir, ccIntakeByServer } from './ccQueue.mts';
import { claimWriter } from './ccWriter.mts';
import { isMentioned } from './mention.mts';
import { isDroppedWorkNotice } from './droppedWorkNotice.mts';
import { kickInitRetry, whenAgentReady, isInitInProgress } from '../lib/initGate.mts';
import type { WebhookPayload, WebhookRoom } from '../types.mts';
import { errorText } from '../lib/logFormat.mts';

// #213 Phase A polish: 自己ループ防止用 sender skip set (env CC_SKIP_SENDER_IDS、CSV)
const ccSkipSenderIds = loadSkipSenderIds();

// Bot ユーザーIDのキャッシュ（起動時に設定）
const botUserIds = new Set<string>();
const botRoomIds = new Set<string>(); // Bot が参加しているルームID
let botAgentId: string | null = null;
let botAgentName: string | null = null;

/**
 * BotユーザーIDを登録（起動時に呼ばれる）
 */
export function registerBotUserId(userId: string, displayName?: string, rooms: Array<{ id: string }> = []): void {
  botUserIds.add(userId);
  botAgentId = userId;
  botAgentName = displayName || 'AI';
  rooms.forEach(r => botRoomIds.add(r.id));
  logger.info(`Registered bot user: ${userId} (${botAgentName}), ${botRoomIds.size} rooms`);
}

/** #589 初期化がまだのときに、つながるのを待つ上限 */
const INIT_WAIT_MS = 15_000;

/**
 * ★ #589 初期化 (Bot のログイン) がまだなら、試し直しを起こしてつながるのを待つ。
 *   以前は dispatcher のガードで捨てていた (試し直しの待ち = 最長 60 秒の間に届いた投稿が失われた)。
 *   webhook が届いた = 本体は上がっているので、すぐ試せばたいていつながる
 */
async function waitForAgentInit(): Promise<void> {
  if (botAgentId || !isInitInProgress()) return;   // 試し直しが走っていなければ待っても来ない
  logger.warn('[init-wait] 初期化 (Bot のログイン) がまだです。試し直しを起こして、最大 15 秒つながるのを待ちます');
  kickInitRetry();
  if (!(await whenAgentReady(INIT_WAIT_MS))) {
    logger.warn('[init-wait] 15 秒待ってもつながりませんでした。この投稿には応答できません');
  }
}

/**
 * アプリ内アシスタントの identity を返す (#338 Phase 1)。
 * クライアントの compose ヘルパーが正しい宛先メンション (@<display_name>) を
 * 組み立てるのに使う。起動時の registerBotUserId で確定するため、未登録なら null。
 */
export function getBotIdentity(): { user_id: string | null; display_name: string | null } {
  return { user_id: botAgentId, display_name: botAgentName };
}

/**
 * Bot の参加ルーム一覧を更新
 */
export function updateBotRooms(rooms: Array<{ id: string }>): void {
  botRoomIds.clear();
  rooms.forEach(r => botRoomIds.add(r.id));
}

/**
 * Webhookイベントを処理
 */
export async function handleWebhook(payload: WebhookPayload): Promise<void> {
  const { event } = payload;

  if (event === 'message.created') {
    await handleMessageCreated(payload);
  } else if (event === 'message.updated') {
    await handleMessageUpdated(payload);
  } else if (event === 'voice.transcription_completed') {
    await handleTranscriptionCompleted(payload);
  } else if (event === 'member.joined') {
    handleMemberJoined(payload);
  } else if (event === 'member.left') {
    handleMemberLeft(payload);
  } else if (event === 'reaction.added') {
    await handleReactionAdded(payload);
  } else {
    logger.debug(`Ignored event: ${event}`);
  }
}

/**
 * cc-queue への配送 (#213 / #387 同報)。
 *
 * ★ 配送先ごとに `appendCcEvent` を呼ぶが、**受付エコーは最後に 1 回だけ**出す。
 *   room の status は 1 つしか無いので、宛先ごとに押し込むと上書きし合う (ccQueue.mts 参照)。
 *
 * ★ 1 宛先の append が失敗しても、残りの宛先への配送は続ける。同報の一部が落ちても
 *   全部を落とすより良い (落ちた分は error に残る)。
 *
 * @param targets 実際に beacon を積む先
 * @param recipients 便に載せる「この message の宛先一覧」。編集経路では targets と異なる
 *   (既に届いている班は積み直さないが、受け手には全体像を見せる)
 * @param tag ログの接頭辞 (編集経路は `[edit-trigger]`)
 * @returns 実際に配送できた project 名
 */
function routeCcEvent(
  message: NonNullable<WebhookPayload['message']>,
  room: WebhookRoom,
  targets: string[],
  recipients: string[],
  tag = '',
): string[] {
  // ★ #491 ゲストの便は配送しない。cc の先は社内の作業用セッション = 部屋の外 (#282 の原則)。
  //   新規の投稿と、編集で足した宛先の両方がここを通るので、判定はここ 1 か所に置く。
  //   ★ 権限が載っていない便 (古い本体) は今までどおり配送する
  if (message.sender?.role === 'guest') {
    logger.info(`${tag}[cc-queue] ゲストの便のため配送していません: @cc-${targets.join(' @cc-')} `
      + `room=${room.name || room.id} sender=${message.sender.display_name || message.sender.id || '?'}`);
    return [];
  }
  // ★ #650 受け箱を書くのは 1 プロセス (docs/14 §6)。書くたびに札を見る。本体が持っていれば書かず、便の id を残す
  const claim = claimWriter(getCcQueueDir());
  if (!claim.ok) {
    logger.error(`${tag}[cc-queue] ★ 受け箱の持ち主が別のプロセス (${claim.holder.process} pid=${claim.holder.pid}) のため書いていません: `
      + `@cc-${targets.join(' @cc-')} id=${message.id} room=${room.name || room.id}。CC_INTAKE を本体と同じ値にしてください (docs/14 §6)`);
    return [];
  }
  const ccPayload = {
    id: message.id,
    room_id: room.id,
    room_name: room.name,
    sender: message.sender,
    content: message.content,
    type: message.type,
    created_at: message.created_at || new Date().toISOString(),
    // #387 受け手が「これは N 班に配られた」と分かる形。無いと 2 班が同じ作業を並行する
    recipients,
  };
  const delivered: string[] = [];
  for (const project of targets) {
    try {
      const filePath = appendCcEvent(project, ccPayload);
      delivered.push(project);
      logger.info(`${tag}[cc-queue] Routed @cc-${project} → ${filePath}`);
    } catch (err) {
      logger.error(`${tag}[cc-queue] Append failed (@cc-${project}): ${errorText(err)}`);
    }
  }
  // #335 受付エコー: 「cc-<project> に届きました」を出し TTL 後に消す (一か八か待ち解消)。
  // beacon は既に積んだので best-effort、失敗しても routing 自体は成立している。
  // ★ #542 アシスタントが参加している部屋でだけ出す。参加していない部屋では元から表示できず、
  //   出そうとして 403 で断られていた (agent-server のエラーの最多、7 日で 66 行)
  if (delivered.length > 0 && botRoomIds.has(room.id)) {
    emitCcAck({ projects: delivered, roomId: room.id, pushStatus: botApi.pushStatus });
  }
  return delivered;
}

/**
 * #386 行頭に書かれているのに配送しなかった宛先を warn に出す (黙って捨てない)。
 *
 * 2026-08-23 の実害は「3 班宛のつもりが 1 班にしか届かず、**送った側も受け取らなかった側も
 * 気づかなかった**」。配送の挙動は #387 で直したが、**1 行目の先頭以外に書かれた宛先は
 * 今も配送しない** (引用・案内表で無関係なセッションを起こさないため) ので、
 * そちらは宣言する。
 */
function warnDroppedCcMentions(
  content: string | null | undefined,
  delivered: string[],
  room: WebhookRoom,
  senderId: string | undefined,
): void {
  const dropped = findDroppedCcMentions(content, delivered);
  if (dropped.length === 0) return;
  logger.warn(
    `[cc-queue] 1 行目の先頭以外にある宛先には配送していません: `
    + `配送先=${delivered.join(',') || '(なし)'} 未配送=${dropped.join(',')} `
    + `room=${room.name || room.id} sender=${senderId || '?'}。`
    + `同報するときは 1 行目の先頭に @cc-a @cc-b と並べてください`,
  );
}

/**
 * #359 (a) の hint ごとの直し方。★ **同じ 1 行に出す**。
 *
 * ★ ログを見る人は「なぜ届かなかったか」より「どう書けば届くか」を要る。種類名だけだと
 *   規約 (docs/06 §6.1) を引きに行くことになり、★★ 実際 2026-09-21 は 3 通とも
 *   **送り手自身が規則を知っていたのに**踏んでいる (#450)。
 */
const UNROUTED_REMEDY: Record<Exclude<UnroutedAddressHint, null>, string> = {
  'decorated-address': '。★ 宛名は 1 行目の行頭に飾りを付けずに素で書いてください (`**@cc-x**` は起こしません)',
  'malformed-cc-mention': '。★ project 名は小文字・英数字とハイフンだけです',
  'team-arrow': '。★ 起こしたい相手がいるなら 1 行目の行頭に @cc-{project} を書いてください',
};

/**
 * 新しい投稿の cc の受け付け (#213・#387・#359 (a))。★ #650 CC_INTAKE=server のときは呼ばない (本体が受け付ける)
 */
function routeCcOnCreated(
  message: NonNullable<WebhookPayload['message']>,
  room: WebhookRoom,
  senderId: string | undefined,
): void {
  const ccProjects = extractCcProjects(message.content);
  if (ccProjects.length > 0) {
    if (shouldSkipCcSender(senderId, ccSkipSenderIds)) {
      // #213 Phase A polish: Claude Code session 等の cc bot からの @cc-* 言及は self-loop の元。skip。
      logger.debug(`[cc-queue] Skipped self-loop sender ${senderId} for @cc-${ccProjects.join(' @cc-')}`);
    } else {
      const delivered = routeCcEvent(message, room, ccProjects, ccProjects);
      // ★ #491 ゲストの便は丸ごと断ったので、「1 行目以外の宛先を捨てた」の warn は出さない (理由が違う)
      if (message.sender?.role !== 'guest') warnDroppedCcMentions(message.content, delivered, room, senderId);
    }
    // continue: dispatch にも通す (bot が同 message に @mention されてれば応答)
  } else {
    // #359 (a): 宛先を書いたつもりで配送されなかった便を可視化する。
    // 2026-08-20 の実害は「3 日間どこにも届かず、痕跡も残らなかった」。
    // ★ silent をやめるだけで 3 日は 1 時間になっていた (issue の選択肢 6)。
    // 精度優先で拾うので info。全件を上げると通常の会話に埋もれて「見えない」に戻る。
    const hint = detectUnroutedAddressHint(message.content);
    if (hint) {
      const head = (message.content || '').split('\n').find(l => l.trim().length > 0) || '';
      logger.info(`[cc-queue] 宛先未解決のため配送していません (${hint}): `
        + `room=${room.name || room.id} sender=${message.sender?.display_name || senderId} head="${head.slice(0, 60)}"`
        + UNROUTED_REMEDY[hint]);
    }
  }
}

/**
 * message.created イベント処理
 */
async function handleMessageCreated(payload: WebhookPayload): Promise<void> {
  const { message, room } = payload;

  if (!message || !room) {
    logger.warn('Invalid payload: missing message or room');
    return;
  }

  // 無限ループ防止: Botが送信したメッセージは無視
  // #292 SPIKE (ENABLE_CROSS_ROOM_DELEGATION=true): in-flight tracking で
  //   同 room 自送 echo は block、別 room delegation post は通す。
  //   safety net: botSendThrottle.isSpikeTripped 時は runtime で旧挙動 fallback。
  //   暴走時は env=false で旧挙動 / サーバー停止で kill。
  const senderId = message.sender?.id;
  if (senderId && botUserIds.has(senderId)) {
    const spikeOff = process.env.ENABLE_CROSS_ROOM_DELEGATION !== 'true' || botSendThrottle.isSpikeTripped();
    if (spikeOff) {
      logger.debug(`Skipped bot message from ${senderId}`);
      return;
    }
    // ★ 改善ループ 46: 自分の停止の知らせは拾わない。再起動後の新しいプロセスは inflight が空なので、
    //   下の判定では通ってしまい、1 対 1 の部屋で AI が知らせに返事をする
    if (isDroppedWorkNotice(message.content)) {
      logger.debug(`Skipped own shutdown notice in ${room.name || room.id}`);
      return;
    }
    if (inflightRooms.isInflight(room.id)) {
      logger.debug(`[SPIKE] Skipped same-room bot echo: ${senderId} in ${room.name || room.id}`);
      return;
    }
    logger.info(`[SPIKE] cross-room delegation accepted: ${senderId} in ${room.name || room.id}`);
  }

  // #213 Phase A: cc-queue routing — `@cc-{project}` mention を file beacon に追記。
  // #387: 1 行目の先頭に並べた宛先 (`@cc-a @cc-b`) は全部に配る (同報)。
  // Bot membership 検証より前に実行 (cc routing は agent-server の Light/Deep dispatch とは独立)。
  // ★ #650 CC_INTAKE=server なら本体が受け付ける (docs/14)。cc の節ごと飛ばす (ログが 2 か所に出ない)
  if (!ccIntakeByServer()) routeCcOnCreated(message, room, senderId);

  // Bot が参加していないルームは無視（ただしルーム一覧を再取得して確認）。判定は ensureBotInRoom 1 つ (改善ループ 71)
  {
    const check = await ensureBotInRoom(botRoomIds, room.id, () => botApi.getRooms());
    if (check.result === 'not-member') { logger.debug(`Skipped: bot not member of room ${room.name || room.id}`); return; }
    // ★ 本体の一時的な失敗 (5xx・時間切れ) は「メンバーでない」と分けて warn で残す (debug では返事が無かった理由が残らなかった)
    if (check.result === 'unknown') { logger.warn(`Skipped: could not confirm bot membership of room ${room.name || room.id}: ${check.error}`); return; }
    if (check.result === 'refreshed-member') logger.info(`Bot room list refreshed, now includes ${room.name || room.id}`);
  }

  // 音声メッセージは voice.transcription_completed で処理する
  if (message.type === 'voice') {
    logger.debug('Skipped voice message (waiting for transcription_completed)');
    return;
  }

  logger.info(`Message received: "${(message.content || '(media)').slice(0, 50)}" in room ${room.name || room.id}`);

  // ディスパッチ
  await waitForAgentInit();   // ★ #589
  await dispatch({
    message,
    room,
    agentId: botAgentId,
    agentName: botAgentName,
  });
}

/**
 * message.updated イベント処理 (#338 Phase 2: 編集トリガー)
 *
 * 「呼び忘れても、編集で @mention を書き足すだけで届く」を実現する。
 * 送信済みメッセージを編集して **先頭 mention を新規に付けた時だけ** 起動する。
 *
 * 非自明な不変条件:
 * - **新規付与時のみ** (`isMentioned(now) && !isMentioned(prev)`)。既に付いていれば発火しない
 *   = 本文だけ再編集しても再応答しない (一度きり)。
 * - **編集者 = 元の投稿者** の時だけ (他人の投稿を勝手に召喚しない)。
 * - bot 自身の編集は skip (self-loop 防止)。
 * サーバは message.updated webhook に previous_content / edited_by を載せている
 * (server/src/routes/messages.mts)。
 */
async function handleMessageUpdated(payload: WebhookPayload): Promise<void> {
  const { message, room } = payload;

  if (!message || !room) {
    logger.warn('Invalid payload: missing message or room');
    return;
  }

  const content = message.content;
  const prevContent = message.previous_content;
  const senderId = message.sender?.id;
  const editorId = message.edited_by?.id;

  // 編集者 = 元の投稿者 の時だけ (他人編集での召喚を防ぐ)
  if (!senderId || !editorId || senderId !== editorId) {
    logger.debug('[edit-trigger] Skipped: editor is not the original sender');
    return;
  }
  // bot 自身の編集は self-loop の元 → skip
  if (botUserIds.has(senderId)) {
    logger.debug(`[edit-trigger] Skipped bot self-edit from ${senderId}`);
    return;
  }

  // cc-queue: 編集で @cc-<project> が新規に付いたら beacon 追記 (cc-bridge の呼び忘れ救済)
  // ★ #387: 宛先が複数になったので「付いたか / 付いていないか」の真偽値ではなく **差分**で見る。
  //   既に届いている班へ積み直すと、同じ便で 2 回起こすことになる。
  // ★ #650 CC_INTAKE=server なら本体が受け付ける (routes/messages.mts の ccIntakeUpdated)
  const ccNow = ccIntakeByServer() ? [] : extractCcProjects(content);
  const ccPrev = new Set(extractCcProjects(prevContent));
  const ccAdded = ccNow.filter((p) => !ccPrev.has(p));
  if (ccAdded.length > 0 && !shouldSkipCcSender(senderId, ccSkipSenderIds)) {
    routeCcEvent(message, room, ccAdded, ccNow, '[edit-trigger]');
  }

  // アシスタント: 編集で @<assistant> が新規に付いたら dispatch (アシスタントの呼び忘れ救済)
  const mentionNow = isMentioned(content, botAgentName);
  const mentionPrev = isMentioned(prevContent, botAgentName);
  if (!(mentionNow && !mentionPrev)) return;

  // Bot が参加していないルームは無視 (handleMessageCreated と同じ ensureBotInRoom、改善ループ 71)
  {
    const check = await ensureBotInRoom(botRoomIds, room.id, () => botApi.getRooms());
    if (check.result === 'not-member') { logger.debug(`[edit-trigger] Skipped: bot not member of room ${room.name || room.id}`); return; }
    if (check.result === 'unknown') { logger.warn(`[edit-trigger] Skipped: could not confirm bot membership of room ${room.name || room.id}: ${check.error}`); return; }
  }

  logger.info(`[edit-trigger] Mention newly added via edit in room ${room.name || room.id} → dispatch`);
  await waitForAgentInit();   // ★ #589
  await dispatch({
    message: { ...message, type: message.type || 'text' },
    room,
    agentId: botAgentId,
    agentName: botAgentName,
  });
}

/**
 * voice.transcription_completed イベント処理
 * 音声メッセージの文字起こし完了時に呼ばれる
 */
async function handleTranscriptionCompleted(payload: WebhookPayload): Promise<void> {
  const { message, room, transcription } = payload;

  if (!message || !room) {
    logger.warn('Invalid transcription payload');
    return;
  }

  // #292 SPIKE: bot transcription も message と同条件 (in-flight + spike trip 両判定)
  const senderId = message.sender?.id;
  if (senderId && botUserIds.has(senderId)) {
    const spikeOff = process.env.ENABLE_CROSS_ROOM_DELEGATION !== 'true' || botSendThrottle.isSpikeTripped();
    if (spikeOff) {
      logger.debug(`Skipped bot transcription from ${senderId}`);
      return;
    }
    if (inflightRooms.isInflight(room.id)) {
      logger.debug(`[SPIKE] Skipped same-room bot transcription echo: ${senderId} in ${room.id}`);
      return;
    }
    logger.info(`[SPIKE] cross-room delegation transcription accepted: ${senderId} in ${room.id}`);
  }

  // 判定は ensureBotInRoom 1 つ (改善ループ 71)
  {
    const check = await ensureBotInRoom(botRoomIds, room.id, () => botApi.getRooms());
    if (check.result === 'not-member') { logger.debug(`Skipped transcription: bot not member of room ${room.id}`); return; }
    if (check.result === 'unknown') { logger.warn(`Skipped transcription: could not confirm bot membership of room ${room.id}: ${check.error}`); return; }
  }

  const text = transcription?.formatted_text || transcription?.raw_text;
  logger.info(`Transcription completed: "${(text || '').slice(0, 50)}" in room ${room.id}`);

  // 文字起こしテキスト付きでディスパッチ
  await waitForAgentInit();   // ★ #589
  await dispatch({
    message: { ...message, content: text, transcription },
    room,
    agentId: botAgentId,
    agentName: botAgentName,
  });
}

/**
 * member.joined イベント処理
 * Bot 自身がルームに追加された場合、botRoomIds を更新
 */
function handleMemberJoined(payload: WebhookPayload): void {
  const { room, member } = payload;
  const memberId = member?.user_id || member?.id;
  if (memberId && botUserIds.has(memberId) && room?.id) {
    botRoomIds.add(room.id);
    logger.info(`Bot joined room: ${room.name || room.id}`);
  }
}

/**
 * member.left イベント処理
 * Bot 自身がルームから退出した場合、botRoomIds を更新
 */
function handleMemberLeft(payload: WebhookPayload): void {
  const { room, member } = payload;
  const memberId = member?.user_id || member?.id;
  if (memberId && botUserIds.has(memberId) && room?.id) {
    botRoomIds.delete(room.id);
    logger.info(`Bot left room: ${room.name || room.id}`);
  }
}

/**
 * reaction.added イベント処理（承認フロー用、将来拡張）
 */
async function handleReactionAdded(payload: WebhookPayload): Promise<void> {
  logger.debug(`Reaction: ${payload.reaction?.emoji} on message ${payload.message?.id}`);
  // TODO: Phase C で承認フロー実装
}
