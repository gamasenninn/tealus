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
import { isMentioned } from './mention.mts';
import { isDroppedWorkNotice } from './droppedWorkNotice.mts';
import { kickInitRetry, whenAgentReady, isInitInProgress } from '../lib/initGate.mts';
import type { WebhookPayload, WebhookRoom } from '../types.mts';
import { errorText } from '../lib/logFormat.mts';
import { readAloudText } from '../lib/ttsReadSenders.mts';
import { readRoomTtsSettings } from '../lib/ttsRoom.mts';
import { speakMessage } from '../lib/ttsSpeak.mts';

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

  // ★ @cc- の受け付け (班の受け箱に積む) は本体がする (docs/14。agent-server の古い側は 2026-12-02 に消した)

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

  // ★ 改善ループ 155: 本文の頭 50 字は書かない。AI 宛てでない投稿も全部ここを通り、30 日で 6,576 行 (約 53 万字) の本文が記録に残っていた
  //   (頭にメールアドレスが入った行もあった)。調べるのに要るのは「どの投稿が届いたか」なので、id・種類・字数にする
  logger.info(`Message received: msg=${message.id ?? '-'} type=${message.type ?? 'text'} len=${(message.content || '').length} in room ${room.name || room.id}`);

  // ★ 部屋の設定で選んだ送り主の投稿は、アシスタントの返事と同じ読み上げに回す (2026-12-09、docs/07 §3.4。既定は誰も選ばれていない)。
  //   読み上げの失敗で AI への振り分けを止めない
  try {
    const aloud = readAloudText(readRoomTtsSettings(room.id), message, botUserIds);
    if (aloud) {
      logger.info(`[TTS] read aloud a chosen sender's post: msg=${message.id ?? '-'} len=${aloud.length} in room ${room.name || room.id}`);
      speakMessage(room.id, aloud, message.sender?.id);   // ★ 書いた人の端末では読まない (2026-12-12 フォーム 7 番 A)
    }
  } catch (err) {
    logger.warn(`[TTS] read-aloud of a chosen sender's post failed: ${errorText(err)}`);
  }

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
  logger.info(`Transcription completed: msg=${message?.id ?? '-'} len=${(text || '').length} in room ${room.id}`);   // 文字起こしの頭は書かない (改善ループ 155)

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
