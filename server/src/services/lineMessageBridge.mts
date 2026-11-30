/**
 * LINE → Tealus post helper
 *
 * LINE webhook で受信した message を Tealus DB に post する helper 群。
 * core SQL pattern は既存 `routes/bot.js` /push-image + `routes/voice.js` から流用、
 * LINE webhook 用 entry point として独立提供 (= Phase 1 では duplicate copy、Phase 2 で
 * 共通 helper 抽出 refactor 想定)。
 *
 * 関連:
 *   - LINE Bridge Phase 1 (= 本日 Day 17 起票予定)
 *   - 既存 reference: routes/bot.js /push-image (line 238-315)、routes/voice.js (line 56-126)
 *   - voice の transcription trigger = `services/transcription.js`
 *
 * @module services/lineMessageBridge
 */
import type { Server } from 'socket.io';
// ★ #490 配信に返信先の中身を添える (socket の message:send と同じ形)。無いと画面は読み込み直すまで引用を出せない
import { fetchReplyMessage } from '../socket/handlers/message.mts';
import { pool } from '../db/pool.mts';
import { logger } from '../utils/logger.mts';
import { mediaPushBody } from './machinePush.mts';
import { announcePost, type Off } from './postEffects.mts';
import type { AuthUser, MediaRow, MessageRow } from '../types.mts';
import type { SavedLineContent } from './lineBridge.mts';
import { transcribeVoiceMessage } from './transcription.mts';
import { generateThumbnail } from './thumbnail.mts';
import { mediaExtras, type MediaExtras } from './mediaExtras.mts';
import { errorText } from '../utils/logFormat.mts';

// ★ ★ Option D refactor (= Day 21 PM): sender info は ★ ★ ★ helper 内で query せず、
// ★ ★ caller (= routes/line.js dispatchEvent) で context object として渡される。
// ★ socket/handlers/message.js (= socket.user) + routes/bot.js (= req.user) + routes/voice.js と 1:1 整合。
// helper 内 DB query ゼロ + module level state ゼロ = test isolation 構造的保証。
// sender = { id, display_name, avatar_url } object form
export type LineSenderContext = Pick<AuthUser, 'id' | 'display_name' | 'avatar_url'>;

/** ★ LINE (#13〜#18) は AI 通知を付けない。付けると LINE のメッセージで @cc-* が agent-server の dispatch を起動する */
const LINE_NO_WEBHOOK: Off = { kind: 'off', reason: '意図 (docs/07 §3.1、docs/05 の不変条件)。LINE の投稿で @cc-* を起動しない' };
/** #14〜#18 メディア。プレビューは付けない (移す前も無し) */
const LINE_MEDIA_NO_PREVIEW: Off = { kind: 'off', reason: '不明 (docs/07 §3.2)。プレビューが付くのは #1 と #13 だけ' };

/** messages テーブル row (= INSERT ... RETURNING *) */

/** media 系 post helper の共通 params */
interface PostMediaParams {
  roomId: string;
  sender: LineSenderContext;
  mediaInfo: SavedLineContent;
  content?: string | null;
  replyTo?: string | null;
  io?: Server | null;
}

/** 保存する添付 1 つ (寸法とサムネイルは保存の前に作っておく。DB のトランザクションの中で画像を読まない) */
interface LineMediaToSave { info: SavedLineContent; extras: MediaExtras }

const NO_EXTRAS: MediaExtras = { width: null, height: null, thumbnailPath: null };

/**
 * LINE の便を 1 つ保存する (BEGIN → messages → message_media → (音声なら) 文字起こしの行 → COMMIT)。
 * ★ リファクタリングループ 19 (12-01): 6 本の写しをここに寄せた。失敗したら ROLLBACK して元のエラーを投げる。
 *   ROLLBACK 自体が失敗しても (接続が切れた等) 元のエラーを隠さない (以前は ROLLBACK の失敗の方が投げられていた)
 */
async function saveLinePost(p: {
  roomId: string;
  senderId: string;
  type: 'text' | 'image' | 'voice' | 'file' | 'video';
  content: string | null;
  replyTo?: string | null;
  media: LineMediaToSave[];
  pendingTranscription?: boolean;
}): Promise<{ message: MessageRow; media: MediaRow[] }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const msgResult = await client.query<MessageRow>(
      `INSERT INTO messages (room_id, sender_id, content, type, reply_to)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [p.roomId, p.senderId, p.content, p.type, p.replyTo || null]
    );
    const message = msgResult.rows[0];
    const media: MediaRow[] = [];
    for (const { info, extras } of p.media) {
      const mediaResult = await client.query<MediaRow>(
        `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, width, height, thumbnail_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [message.id, info.relativePath, info.fileName, info.mimeType, info.fileSize, extras.width, extras.height, extras.thumbnailPath]
      );
      media.push(mediaResult.rows[0]);
    }
    // pending transcription record (= voice.js 同型)
    if (p.pendingTranscription) {
      await client.query(`INSERT INTO voice_transcriptions (message_id, status) VALUES ($1, 'pending')`, [message.id]);
    }
    await client.query('COMMIT');
    return { message, media };
  } catch (err) {
    await client.query('ROLLBACK').catch((e: unknown) => logger.error(`[lineMessageBridge] ROLLBACK に失敗: ${errorText(e)}`));
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 保存のあとの付随処理 (配信・通知・プレビュー)。★ 便はもう保存してあるので、ここで失敗しても投げない。
 * ★ リファクタリングループ 19: 以前これを拾っていたのは音声だけで、ほかの 5 本は ROLLBACK (効かない) して投げ、
 *   呼び手 (routes/line.mts) が LINE の便との対応 (linkPosted) を書かずに飛ばした = その便への LINE の引用返信が引き当てられなくなった
 *   (11-30 に routes/media の同じ形を直した。リファクタリングループ 11)
 */
async function afterSave(kind: string, messageId: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.error(`[lineMessageBridge] ${kind} の保存のあとの付随処理に失敗 (便は保存済み msg=${messageId}): ${errorText(err)}`);
  }
}

/** 配信に載せる送り手と返信先 (#490 socket の message:send と同じ形) */
async function emitBase(message: MessageRow, sender: LineSenderContext, replyTo?: string | null) {
  return { ...message, sender_display_name: sender.display_name, sender_avatar_url: sender.avatar_url, reply_to_message: replyTo ? await fetchReplyMessage(replyTo) : null };
}

/** 機械の投稿の通知 (#463 ルームの管理者が「機械の投稿も鳴らす」を選んだルームだけ鳴らす。連投もまとめない、利用者判断) */
const machinePush = (roomId: string, sender: LineSenderContext, messageId: string, body: string) =>
  ({ kind: 'machine' as const, post: { roomId, senderId: sender.id, senderName: sender.display_name, messageId, body } });

/**
 * text message を Tealus に post
 *
 * @param params.roomId
 * @param params.sender - sender context object (= { id, display_name, avatar_url }、socket.user / req.user 同型)
 * @param params.content - LINE message.text
 * @param params.replyTo
 * @param params.io - Socket.IO instance (= broadcast、optional)
 */
export async function postTextToTealus(
  { roomId, sender, content, replyTo, io }: {
    roomId: string;
    sender: LineSenderContext;
    content: string;
    replyTo?: string | null;
    io?: Server | null;
  }
): Promise<{ message: MessageRow }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');

  const { message } = await saveLinePost({ roomId, senderId: sender.id, type: 'text', content: content || '', replyTo, media: [] });

  // ★ 付随処理 4 つは announcePost から (#383 段階 1、docs/07 §5.1)。中身は __tests__/socket/linePostPayload で固定
  // ★★ 移したことで順番だけ変わった: 以前は「配信 → プレビュー → 通知」、今は入口の順の「配信 → 通知 → プレビュー」
  //   (2026-10-02 利用者判断)。どちらも待たずに投げるので差は無い
  //
  // ★ リンクプレビュー (2026-08-14)。socket 経由の投稿にしか付いておらず、LINE 経由は
  //   ずっと素の URL のままだった (実測: link_previews 239 件はすべて socket 経由の人間 4 名、
  //   LINE 経由のリンク投稿 13 件はプレビュー 0 件)。OGP 取得自体は動いていて、
  //   **経路が増えたときに、投稿に付随する処理が一緒に増えていなかった**だけ。
  //   socket 側 (socket/handlers/message.mts) と同じく待たずに投げる — OGP 取得は外に出るので、
  //   失敗しても投稿を止めない。
  //
  // ★ プッシュ通知 (2026-08-14)。socket と media にしか付いておらず、LINE 経由は飛んでいなかった。
  //   Tealus しか見ていない人は、アプリを閉じている間 LINE の投稿に気づけない
  //   (投稿・データは欠けない。開けばサーバの未読数から取り直すのでバッジも直る)。
  //
  //   ★ text はいつも鳴らす。当時の実測 (直近 7 日、出品写真・動画): image 24.4/日・video 4.3/日 に対し
  //   text は 2.6/日。画像は 3 秒間隔で連投されるので、画像は鳴らしていなかった。
  //   ★ 2026-09-28 (#463): 画像・動画・音声・ファイルは、ルームの管理者が「機械の投稿の通知: 鳴らす」を
  //   選んだルームだけ鳴らす (各 post*ToTealus の pushMachinePost)。まとめる仕組みは作らず 1 件ずつ (利用者判断)。
  //
  //   ★★ webhook (fireWebhooks) は **付けない**。docs/05 の不変条件で「message.created を
  //   発火するのは socket の message:send のみ」。付けると LINE のメッセージで @cc-* が
  //   agent-server の dispatch を起動する = 別の挙動変更になる。
  await afterSave('text', message.id, async () => announcePost({
    roomId,
    io: io ?? null,
    emit: await emitBase(message, sender, replyTo),
    push: { kind: 'human', senderId: sender.id, payload: { title: sender.display_name, body: (content || '').slice(0, 100), data: { roomId, messageId: message.id } } },
    webhook: LINE_NO_WEBHOOK,
    preview: { kind: 'on', messageId: message.id, text: content || '' },
  }));

  logger.info(`[lineMessageBridge] text post: room=${roomId} msg=${message.id}`);
  return { message };
}

/**
 * ★ #531 LINE の画像のサムネイル。以前は作っておらず (動画は作っていた)、一覧が原寸を 1 枚ずつ読んでいた
 *   (2026-10-09 時点で 9,879 枚・3.5GB。docs/setup-line-bridge.md は「投影 + サムネイル」と書いていた)。
 *   作れなくても投稿はする (null)
 */
const lineImageExtras = (mediaInfo: { filePath: string; mimeType: string }) =>
  mediaExtras(mediaInfo.filePath, mediaInfo.mimeType, { isImage: true, tag: '[lineMessageBridge]' });

/**
 * image message を Tealus に post
 *
 * @param params.roomId
 * @param params.sender
 * @param params.mediaInfo - lineBridge.saveLineContentToFile の return value
 * @param params.content
 * @param params.replyTo
 * @param params.io
 */
export async function postImageToTealus(
  { roomId, sender, mediaInfo, content, replyTo, io }: PostMediaParams
): Promise<{ message: MessageRow; media: MediaRow }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');
  if (!mediaInfo) throw new Error('mediaInfo is required');

  // 寸法とサムネイル (人・機械のアップロードと共通、services/mediaExtras。失敗時は null で続行)
  const extras = await lineImageExtras(mediaInfo);
  const { message, media } = await saveLinePost({ roomId, senderId: sender.id, type: 'image', content: content || null, replyTo, media: [{ info: mediaInfo, extras }] });

  // ★ 付随処理は announcePost から (#383 段階 1、docs/07 §5.1)。中身は __tests__/socket/linePostPayload で固定
  await afterSave('image', message.id, async () => announcePost({
    roomId,
    io: io ?? null,
    emit: { ...(await emitBase(message, sender, replyTo)), media },
    push: machinePush(roomId, sender, message.id, mediaPushBody('📷 写真', content)),
    webhook: LINE_NO_WEBHOOK,
    preview: LINE_MEDIA_NO_PREVIEW,
  }));

  logger.info(`[lineMessageBridge] image post: room=${roomId} msg=${message.id} file=${mediaInfo.fileName}`);
  return { message, media: media[0] };
}

/**
 * 複数 image を 1 メッセージに束ねて Tealus に post (#353 imageSet 用)
 *
 * routes/media.mts のマルチアップロード同型 (= 1 message + N message_media 行)。
 * mediaInfos は caller 側で imageSet.index 昇順ソート済みの前提 (= lineImageSetBuffer が保証)。
 *
 * @param params.roomId
 * @param params.sender
 * @param params.mediaInfos - 保存済みメディア配列 (1 枚以上)
 * @param params.content - sender label (= applyContentLabel 済)
 * @param params.io
 */
export async function postImagesToTealus(
  { roomId, sender, mediaInfos, content, io }: {
    roomId: string;
    sender: LineSenderContext;
    mediaInfos: SavedLineContent[];
    content?: string;
    io?: Server | null;
  }
): Promise<{ message: MessageRow; media: MediaRow[] }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');
  if (!mediaInfos || mediaInfos.length === 0) throw new Error('mediaInfos is required (non-empty)');

  const toSave: LineMediaToSave[] = [];
  for (const info of mediaInfos) toSave.push({ info, extras: await lineImageExtras(info) });   // postImageToTealus と同じ
  const { message, media } = await saveLinePost({ roomId, senderId: sender.id, type: 'image', content: content || null, media: toSave });

  await afterSave('image-set', message.id, async () => announcePost({
    roomId,
    io: io ?? null,
    emit: { ...(await emitBase(message, sender, null)), media },
    push: machinePush(roomId, sender, message.id, mediaPushBody(`📷 写真 (${media.length} 件)`, content)),
    webhook: LINE_NO_WEBHOOK,
    preview: LINE_MEDIA_NO_PREVIEW,
  }));

  logger.info(`[lineMessageBridge] image-set post: room=${roomId} msg=${message.id} files=${media.length}`);
  return { message, media };
}

/**
 * voice message を Tealus に post (= voice.js 同型 + transcribeVoiceMessage 自動 trigger)
 *
 * @param params.roomId
 * @param params.sender
 * @param params.mediaInfo - lineBridge.saveLineContentToFile の return value
 * @param params.content - caption (= #309 案A の sender label 等、null 可)
 * @param params.replyTo
 * @param params.io
 */
export async function postVoiceToTealus(
  { roomId, sender, mediaInfo, content, replyTo, io }: PostMediaParams
): Promise<{ message: MessageRow; media: MediaRow }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');
  if (!mediaInfo) throw new Error('mediaInfo is required');

  const { message, media } = await saveLinePost({
    roomId, senderId: sender.id, type: 'voice', content: content || null, replyTo,
    media: [{ info: mediaInfo, extras: NO_EXTRAS }], pendingTranscription: true,
  });

  // ★ 保存のあとの失敗で文字起こしを始めないままにしない (改善ループ 29 回目、本体の音声の口 voice.mts と同じ形)
  await afterSave('voice', message.id, async () => announcePost({
    roomId,
    io: io ?? null,
    emit: { ...(await emitBase(message, sender, replyTo)), media },
    push: machinePush(roomId, sender, message.id, mediaPushBody('🎤 音声メッセージ', content)),
    webhook: LINE_NO_WEBHOOK,
    preview: LINE_MEDIA_NO_PREVIEW,
  }));

  // ★ ★ ★ Background transcription trigger (= voice.js line 116-118 同型)
  // ★ #383 で announcePost の後に置いた (#8 と同じ並び)。以前は配信と通知の間で、機械の通知を待つ分 (DB 1 回) だけ早かった
  // organon polyseme inject (= 5/31 Day 15 完成) もここから自動連動
  try {
    transcribeVoiceMessage(message.id, mediaInfo.relativePath, io, roomId).catch((err: unknown) => {
      logger.error(`[lineMessageBridge] Background transcription error: ${errorText(err)}`);
    });
  } catch (e) {
    logger.warn(`[lineMessageBridge] transcribeVoiceMessage not available: ${errorText(e)}`);
  }

  logger.info(`[lineMessageBridge] voice post: room=${roomId} msg=${message.id} file=${mediaInfo.fileName}`);
  return { message, media: media[0] };
}

/**
 * file message を Tealus に post (= Phase 2.1、bot.js /push-file 同型)
 *
 * 一般 file (= 画像/動画/PDF 等の任意添付) を file type で投影。寸法とサムネイルは画像のときだけ (改善ループ 34・リファクタリングループ 19)、
 * transcribe trigger なし。LINE webhook の type=file event 用。
 *
 * @param params.roomId
 * @param params.sender
 * @param params.mediaInfo - lineBridge.saveLineContentToFile の return value
 * @param params.content
 * @param params.replyTo
 * @param params.io
 */
export async function postFileToTealus(
  { roomId, sender, mediaInfo, content, replyTo, io }: PostMediaParams
): Promise<{ message: MessageRow; media: MediaRow }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');
  if (!mediaInfo) throw new Error('mediaInfo is required');

  // ★ 「ファイル」として届いた写真にもサムネイルを作る (改善ループ 34)。無いと、メディアの一覧が原寸 (数 MB) を読む。
  //   画像だけ (動画・PDF は作らない)。失敗しても投稿は続ける
  // ★ リファクタリングループ 19: 縦横も入れる (bot の push-file と同じ services/mediaExtras。以前はサムネイルだけで、縦横は null)
  const extras = mediaInfo.mimeType?.startsWith('image/')
    ? await mediaExtras(mediaInfo.filePath, mediaInfo.mimeType, { tag: '[lineMessageBridge]' })
    : NO_EXTRAS;
  const { message, media } = await saveLinePost({ roomId, senderId: sender.id, type: 'file', content: content || null, replyTo, media: [{ info: mediaInfo, extras }] });

  await afterSave('file', message.id, async () => announcePost({
    roomId,
    io: io ?? null,
    emit: { ...(await emitBase(message, sender, replyTo)), media },
    push: machinePush(roomId, sender, message.id, mediaPushBody(`📎 ${mediaInfo.fileName}`, content)),
    webhook: LINE_NO_WEBHOOK,
    preview: LINE_MEDIA_NO_PREVIEW,
  }));

  logger.info(`[lineMessageBridge] file post: room=${roomId} msg=${message.id} file=${mediaInfo.fileName}`);
  return { message, media: media[0] };
}

/**
 * video message を Tealus に post (= Phase 2.1、bot.js /push-image video 同型 + ffmpeg thumbnail)
 *
 * video type で投影。thumbnail は generateThumbnail (= ffmpeg 既存) で 1sec frame extract。
 * width/height は null 固定 (= video metadata 取得は Phase 3 課題、ffprobe dependency 必要)。
 * transcribe trigger なし (= voice 専用)。
 *
 * @param params.roomId
 * @param params.sender
 * @param params.mediaInfo - lineBridge.saveLineContentToFile の return value
 * @param params.content
 * @param params.replyTo
 * @param params.io
 */
export async function postVideoToTealus(
  { roomId, sender, mediaInfo, content, replyTo, io }: PostMediaParams
): Promise<{ message: MessageRow; media: MediaRow }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');
  if (!mediaInfo) throw new Error('mediaInfo is required');

  // thumbnail 生成 (= 既存 generateThumbnail、失敗時は null fallback)
  let thumbnailPath: string | null = null;
  try {
    thumbnailPath = await generateThumbnail(mediaInfo.filePath, mediaInfo.mimeType);
  } catch (e) {
    logger.warn(`[lineMessageBridge] generateThumbnail failed for video: ${errorText(e)}`);
  }
  const { message, media } = await saveLinePost({
    roomId, senderId: sender.id, type: 'video', content: content || null, replyTo,
    media: [{ info: mediaInfo, extras: { ...NO_EXTRAS, thumbnailPath } }],
  });

  await afterSave('video', message.id, async () => announcePost({
    roomId,
    io: io ?? null,
    emit: { ...(await emitBase(message, sender, replyTo)), media },
    push: machinePush(roomId, sender, message.id, mediaPushBody('🎬 動画', content)),
    webhook: LINE_NO_WEBHOOK,
    preview: LINE_MEDIA_NO_PREVIEW,
  }));

  logger.info(`[lineMessageBridge] video post: room=${roomId} msg=${message.id} file=${mediaInfo.fileName} thumb=${thumbnailPath || 'null'}`);
  return { message, media: media[0] };
}

/** LINE webhook の location event fields */
export interface LineLocation {
  /** 場所名、user 任意 */
  title?: string | null;
  /** 住所、user 任意 */
  address?: string | null;
  /** 緯度 */
  latitude?: number | null;
  /** 経度 */
  longitude?: number | null;
}

/**
 * location message を Tealus に post (= Phase 2.2)
 *
 * LINE webhook の location event を ★ text type + markdown で Tealus 投影。
 * 内部で postTextToTealus を呼び出し、★ Tealus 既存 MessageBubble の markdown rendering で
 * 「📍 + 緯度経度 + Google Maps link」 が自動表示される (= messages schema 変更なし)。
 *
 * @param params.roomId
 * @param params.sender
 * @param params.location - LINE webhook の location event fields
 *   - title: string|null (= 場所名、user 任意)
 *   - address: string|null (= 住所、user 任意)
 *   - latitude: number (= 緯度)
 *   - longitude: number (= 経度)
 * @param params.senderLabel - 送信者ラベル「氏名@グループ名」(= #309 案A、先頭行に太字で付与)
 * @param params.replyTo
 * @param params.io
 */
export async function postLocationToTealus(
  { roomId, sender, location, senderLabel, replyTo, io }: {
    roomId: string;
    sender: LineSenderContext;
    location: LineLocation;
    senderLabel?: string | null;
    replyTo?: string | null;
    io?: Server | null;
  }
): Promise<{ message: MessageRow }> {
  if (!roomId) throw new Error('roomId is required');
  if (!sender) throw new Error('sender is required');
  if (!location) throw new Error('location is required');

  const { title, address, latitude, longitude } = location;

  // 全 field null (= 緯度経度すらない) は throw、★ 緯度経度のみあれば OK
  const hasCoords = latitude !== null && latitude !== undefined && longitude !== null && longitude !== undefined;
  const hasLabel = title || address;
  if (!hasCoords && !hasLabel) {
    throw new Error('location must have at least latitude/longitude or title/address');
  }

  const label = title || address || '位置情報';
  const coordsLine = hasCoords ? `緯度: ${latitude}, 経度: ${longitude}` : '';
  const mapsUrl = hasCoords ? `https://maps.google.com/?q=${latitude},${longitude}` : null;

  // markdown format (= Tealus MessageBubble で remarkGfm + remarkBreaks 自動 rendering)
  // #309 案A: senderLabel があれば先頭行に「[氏名@グループ名]」を付与
  const lines: string[] = [];
  if (senderLabel) lines.push(`[${senderLabel}]`);
  lines.push(`📍 ${label}`);
  if (address && address !== label) lines.push(address);
  if (coordsLine) lines.push(coordsLine);
  if (mapsUrl) lines.push('', `[地図を開く](${mapsUrl})`);
  const content = lines.join('\n');

  return postTextToTealus({ roomId, sender, content, replyTo, io });
}
