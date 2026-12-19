import { getIo } from '../io-registry.mts';
import { announceMessageTags } from '../services/tagAnnounce.mts';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { isUuid, badIdMessage } from '../utils/uuid.mts';
import { ttsAuthorField } from '../utils/ttsAuthor.mts';
import multer from 'multer';
import type { Server } from 'socket.io';
import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { upload, MEDIA_ROOT, getMessageType, getSubdir, decodeFileName, rejectOversizedUpload, uploadSizeError, discardUploadOnFailure } from '../middleware/upload.mts';
import sharp from 'sharp';
import { mediaExtras } from '../services/mediaExtras.mts';
import { insertTranscriptionVersion } from '../services/transcriptionVersions.mts';
import { fireWebhooks } from '../services/webhook.mts';
import { transcribeMessage } from '../services/transcription.mts';
import { postAsUser } from '../services/postAsUser.mts';
import { BOT_POST_TYPES, typeNotAllowedMessage, MAX_CONTENT_LENGTH, contentTooLongMessage } from '../services/messageTypes.mts';
import { announcePost } from '../services/postEffects.mts';
import { insertSystemMessage } from '../services/systemMessage.mts';
import { isRoomMember } from '../services/roomMembership.mts';
import { formatLocalTime } from '../lib/localTime.mts';
import { announceRoomJoined } from '../services/roomJoined.mts';
import { recordHeartbeat, validateHeartbeatBody } from '../services/heartbeats.mts';
import { noteAssistantSender } from '../services/cc/ccIntake.mts';
import { emitAgentStatus } from '../services/agentStatus.mts';
import { readRequester, requesterOf, scopeByRoom, scopeByMessage, requesterRoomCondition, hidesLocalOnly } from '../services/requesterScope.mts';
import { isDeliverableName, notDeliverableMessage } from '../services/deliverableFile.mts';
import { markReadAndBroadcast } from '../services/readCounts.mts';
import { announceUnreadChanged } from '../services/unreadChanged.mts';
import { buildSnippet, escapeLike } from '../services/searchSnippet.mts';
import { buildBotSearchQuery } from '../services/botSearchQuery.mts';
import { buildBotMessagesQuery, latestTranscriptionsQuery, parseBotMessagesLimit, transcriptionColumns, buildBotUnreadQuery } from '../services/botMessagesQuery.mts';
import { LIVE_TAG_USES_JOIN, listTagUsage } from '../services/tagRepo.mts';
import type { MediaRow, MessageRow } from '../types.mts';
import { parseLimit, parseOffset } from '../utils/queryLimit.mts';
import { getLatestTranscription, latestTranscriptionLateral } from '../services/transcriptionLatest.mts';

// app.js (CJS) は routes 側を require するため、ここから top-level import すると循環参照になる。
// 元コード同様に handler 実行時の lazy require で io を取得する (app.js の TS 化時に更新)。
const require = createRequire(import.meta.url);

export const router = express.Router();

// ★ 「部屋にいるか」は services/roomMembership の isRoomMember 1 つ (リファクタリングループ 11。以前は同じ SQL を 7 か所に写していた)
const NOT_MEMBER = 'このルームのメンバーではありません';

router.use(authenticate);
// ★ 2026-12-07 (12-06 Q0 の 6 番、小野さん判断 A): お客様の口座は、この口を全部使えない。
//   この口は機械の口座と、人と同じ扱いの連携用の口座 (EC窓口: 読む・投稿する) のためのもの。
//   11-22〜12-06 の記録で、お客様・社員の口座からの呼び出しは 0 回だった
router.use((req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role === 'guest') return res.status(403).json({ error: 'お客様のアカウントでは使えません' });
  next();
});
/** 部屋に鳴らす・出すだけの口 (読み上げ・状態・鼓動) は機械の口座だけ。人の口座が呼ぶ用が無く、いたずらに使える */
function botOnly(req: Request, res: Response, next: NextFunction): Response | void {
  if (!req.user?.is_bot) return res.status(403).json({ error: 'この口は機械の口座だけが使えます' });
  next();
}
router.use(requireUuidRoomId);
router.use(readRequester);   // ★ #564 X-Tealus-Requester (AI の依頼した人) があれば、読み取りをその人の部屋に絞る

// ============================================
// DB row 型 (SELECT 列 / RETURNING * に対応)
// ============================================

/** messages テーブルの行 (SELECT * / RETURNING *) */

/** GET /messages の行 (m.* + sender_display_name)。reactions / transcription は後段で付与 */
interface BotMessageListRow extends MessageRow {
  sender_display_name: string;
  reactions?: { emoji: string; count: number }[];
  transcription?: TranscriptionVerbosityRow;
  reply_to_message?: BotReplyExcerpt | null;
}

/** ★ #490 返信先の要点 (AI が引用元を引き直さなくても分かるように) */
interface BotReplyExcerpt {
  id: string;
  sender_display_name: string | null;
  type: string | null;
  content: string | null;
  is_deleted: boolean;
  created_at_local: string | null;
}

/** 返信先の本文はこの字数で切る (一覧に全文を載せると、長い議事録への返信で応答が膨らむ) */
const REPLY_EXCERPT_CHARS = 200;

/** message_reactions の emoji 集約行 */
interface ReactionAggRow {
  message_id: string;
  emoji: string;
  count: number;
}

/** voice_transcriptions の verbosity 制御 SELECT 行 (#219: 列は動的に増減) */
interface TranscriptionVerbosityRow {
  id: string;
  status: string;
  version: number;
  formatted_text?: string | null;
  raw_text?: string | null;
}

/** voice_transcriptions の text 3 列 (media / cache 返却用) */
interface TranscriptionTextRow {
  raw_text: string | null;
  formatted_text: string | null;
  status: string;
}

// --- TTS audio cache (in-memory, transient) ---
// agent-server から POST /tts-audio で WAV を受信、room に Socket.IO でURL通知。
// client は GET /tts-audio/:id で取得して <audio> で再生。
// 5 分 TTL で自動削除 (TTS は永続化不要)。
const TTS_AUDIO_TTL_MS = 5 * 60 * 1000;
const TTS_AUDIO_MAX_SIZE = 10 * 1024 * 1024; // 10MB (Light agent の長文応答に対応、#189 / #199 follow-up)
const ttsAudioCache = new Map<string, { buffer: Buffer; contentType: string; expiresAt: number }>(); // id → { buffer, contentType, expiresAt }
const ttsAudioMemoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: TTS_AUDIO_MAX_SIZE },
});

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of ttsAudioCache) {
    if (entry.expiresAt < now) ttsAudioCache.delete(id);
  }
}, 60_000).unref();

/**
 * POST /api/bot/push
 * Send a message to a room (with Socket.IO broadcast)
 */
router.post('/push', scopeByRoom('body'), async (req, res) => {
  const { room_id, content, type = 'text' } = req.body as { room_id?: string; content?: string; type?: string };
  const userId = req.user!.id;

  if (!room_id) {
    return res.status(400).json({ error: 'room_id は必須です' });
  }
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'content は必須です' });
  }
  if (content.length > MAX_CONTENT_LENGTH) return res.status(400).json({ error: contentTooLongMessage(content.length) });
  // ★ ボットの投稿は text と form だけ (2026-10-02、services/messageTypes.mts)。AI が system などを混ぜる間違いを止める
  if (!BOT_POST_TYPES.includes(type)) return res.status(400).json({ error: typeNotAllowedMessage(type, BOT_POST_TYPES) });

  // ★ メンバー確認 → INSERT → socket 配信 → webhook は postAsUser に集約 (#382)。
  //   ルームトリガーが同じ 4 つを必要とし、書き写すと必ず片方だけ直る形になる。
  const result = await postAsUser({
    roomId: room_id,
    sender: { id: userId, display_name: req.user!.display_name, avatar_url: req.user!.avatar_url ?? null },
    content,
    type,
  });

  if (!result.ok) {
    if (result.code === 'not_member') return res.status(403).json({ error: result.reason });
    return res.status(500).json({ error: E.SERVER_ERROR });
  }

  logger.info(`Bot push: ${req.user!.display_name} → room ${room_id}`);
  res.status(201).json({ message: result.message });
});

/**
 * POST /api/bot/tts-speak
 * Notify all room members to speak the given text via their browser's Web Speech API.
 * Used by agent-server when TTS_PROVIDER=browser (no DB write, no message creation).
 */
router.post('/tts-speak', botOnly, scopeByRoom('body'), async (req, res) => {
  const { room_id, text } = req.body as { room_id?: string; text?: string };
  const userId = req.user!.id;

  if (!room_id) {
    return res.status(400).json({ error: 'room_id は必須です' });
  }
  if (!text || !text.trim()) {
    return res.status(400).json({ error: 'text は必須です' });
  }

  try {
    // Check membership (same gate as /push)
    if (!(await isRoomMember(room_id, userId))) return res.status(403).json({ error: NOT_MEMBER });

    // Socket.IO broadcast — clients with ttsReadAloud=on will speak via Web Speech API
    const io = getIo();
    io.to(room_id).emit('tts:speak', {
      id: crypto.randomUUID(),   // ★ 改善ループ 164: 画面の「同じ端末で 1 回」の鍵 (文だと同じ文が続くと 2 回目を読まなかった)
      text: text.trim(),
      room_id,
      sender_id: userId,
      ...ttsAuthorField((req.body as { author_id?: unknown }).author_id),   // ★ 書いた人の端末では読まない (2026-12-12 フォーム 7 番 A)
    });

    res.status(202).json({ ok: true });
  } catch (err) {
    logger.error('Bot tts-speak error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/bot/tts-audio
 * Receive a synthesized WAV from agent-server and broadcast a URL to room members.
 * The WAV stays in memory cache (5 min TTL); clients fetch via GET /tts-audio/:id.
 *
 * This is the new TTS delivery path that replaces mediasoup PlainTransport
 * for aivis-cloud auto-readout. See #189.
 */
// ★ 改善ループ 159: 読み上げの音声も「部屋に鳴らす口」なので機械の口座だけ (12-07 の決めで tts-speak だけに付いていた)
router.post('/tts-audio', botOnly, ttsAudioMemoryUpload.single('audio'), uploadSizeError, requireUuidRoomId, scopeByRoom('body'), async (req: Request, res: Response) => {
  const { room_id } = req.body as { room_id?: string };
  const userId = req.user!.id;
  const file = req.file;

  if (!room_id) {
    return res.status(400).json({ error: 'room_id は必須です' });
  }
  if (!file) {
    return res.status(400).json({ error: 'audio ファイルが添付されていません' });
  }

  try {
    if (!(await isRoomMember(room_id, userId))) return res.status(403).json({ error: NOT_MEMBER });

    const id = crypto.randomBytes(16).toString('hex');
    ttsAudioCache.set(id, {
      buffer: file.buffer,
      contentType: file.mimetype || 'audio/wav',
      expiresAt: Date.now() + TTS_AUDIO_TTL_MS,
    });

    const url = `/api/bot/tts-audio/${id}`;
    const io = getIo();
    io.to(room_id).emit('tts:audio', {
      url,
      room_id,
      sender_id: userId,
      ...ttsAuthorField((req.body as { author_id?: unknown }).author_id),   // ★ 書いた人の端末では読まない (2026-12-12 フォーム 7 番 A)
    });

    res.status(202).json({ ok: true, id, url });
  } catch (err) {
    logger.error('Bot tts-audio error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

// ★ 2026-09-29: 形の崩れた ID (会話モードの AI が「754...」と省略して渡した) を確かめずに DB に投げ、
//   500 を返していた。パスの :id と、クエリ・本文の room_id を確かめて 400 と理由を返す (utils/uuid.mts)。
//   tts-audio の :id は読み上げ音声の鍵で UUID ではないので付けない
function requireUuidId(req: Request, res: Response, next: NextFunction): void {
  const id = String(req.params.id ?? '');
  if (isUuid(id)) { next(); return; }
  res.status(400).json({ error: badIdMessage(id) });
}

/** クエリと本文の room_id。★ ファイルを送る route は本文を道具の中で読むので、読んだあとにも付ける */
function requireUuidRoomId(req: Request, res: Response, next: NextFunction): void {
  for (const v of [req.query.room_id, (req.body as { room_id?: unknown } | undefined)?.room_id]) {
    if (typeof v === 'string' && !isUuid(v)) { res.status(400).json({ error: badIdMessage(v) }); return; }
    // ★ 改善ループ 150: 文字でない room_id (同じ欄を重ねると配列になる) も 400。以前は形の確かめを通り抜け、後ろの処理の失敗 (500) で止まっていた
    if (v !== undefined && v !== null && typeof v !== 'string') { res.status(400).json({ error: 'room_id は 1 つの文字列で指定してください' }); return; }
  }
  next();
}

/**
 * GET /api/bot/tts-audio/:id
 * Serve a cached TTS WAV. Returns 404 if expired or not found.
 */
router.get('/tts-audio/:id', (req, res) => {
  const entry = ttsAudioCache.get(req.params.id);
  if (!entry || entry.expiresAt < Date.now()) {
    if (entry) ttsAudioCache.delete(req.params.id);
    return res.status(404).json({ error: '音声が見つからないか、有効期限切れです' });
  }
  res.set('Content-Type', entry.contentType);
  res.set('Cache-Control', 'no-store');
  res.send(entry.buffer);
});

/**
 * POST /api/bot/status
 * Send a status update to a room (displayed as typing-indicator style, not a message)
 */
router.post('/status', botOnly, async (req, res) => {
  const { room_id, status, message } = req.body as { room_id?: string; status?: string; message?: string };
  const userId = req.user!.id;

  if (!room_id) {
    return res.status(400).json({ error: 'room_id は必須です' });
  }
  if (!status) {
    return res.status(400).json({ error: 'status は必須です' });
  }

  try {
    // ★ メンバーの部屋にだけ流す (/api/bot はボット専用ではない)
    if (!(await isRoomMember(room_id, userId))) {
      return res.status(403).json({ error: 'このルームのメンバーではありません' });
    }
    // ★ #650 表示は 1 か所から配る (部屋ごとの番号を進める。cc の「届きました」を消す idle がそれを見る)
    emitAgentStatus(room_id, { agent_id: userId, status, message: message || '', display_name: req.user!.display_name });

    res.json({ success: true });
  } catch (err) {
    logger.error('Bot status error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/bot/heartbeat
 * Tealus の部品 (tealus-cli など) が「生きている」を送る (#595、docs/09 §3.2)。
 * ★ 送った人と名前の組ごとに 1 行だけ覚える。部屋には何も流さない。
 */
router.post('/heartbeat', botOnly, async (req, res) => {
  const v = validateHeartbeatBody(req.body);
  if (typeof v === 'string') return res.status(400).json({ error: v });
  try {
    await recordHeartbeat(req.user!.id, v.name, v.info);
    if (v.name === 'agent-server') noteAssistantSender(req.user!.id);   // ★ 構造の見直し 18: 聞きに行かずに、鼓動の送り主を覚える
    res.json({ success: true });
  } catch (err) {
    logger.error('Bot heartbeat error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * 画像・ファイルの説明文も本文と同じ上限 (改善ループ 17 回目)。multipart の欄は multer の既定 (1MB) まで通っていた。
 * 断るときは受け取ったファイルを消す (rejectOversizedUpload と同じ)
 */
async function rejectLongCaption(content: unknown, file: Express.Multer.File, res: Response): Promise<boolean> {
  if (typeof content !== 'string' || content.length <= MAX_CONTENT_LENGTH) return false;
  await fs.promises.unlink(file.path).catch(() => {});
  res.status(400).json({ error: contentTooLongMessage(content.length) });
  return true;
}

/**
 * 先頭の印で、中身が画像の形かを見る。★ SVG は入れない (本体のオリジンで開くと中のスクリプトが動きうる)
 * (file-type は ESM 専用で Jest から動的 import できないので、受ける種類だけを自分で見る)
 */
export function looksLikeImage(head: Buffer): boolean {
  const at = (i: number, ...bytes: number[]) => bytes.every((b, k) => head[i + k] === b);
  const ascii = (i: number, str: string) => head.toString('latin1', i, i + str.length) === str;
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return true;   // PNG
  if (at(0, 0xff, 0xd8, 0xff)) return true;                                  // JPEG
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return true;                // GIF
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return true;                    // WebP
  // ★ HEIC・BMP は入れない (改善ループ 39)。Chrome・Android で表示できない / サムネイルを作れない。★ AVIF は通す (画面の口 imageUpload は断るが、チャットの添付 media.mts は通す)
  if (ascii(4, 'ftyp')) return ['avif', 'avis'].includes(head.toString('latin1', 8, 12));   // AVIF
  return false;
}

/** ★ 終わりまで読めるか (改善ループ 39)。11-02 17:16 の 2 枚目は印も寸法もあるのに途中で切れていた */
async function decodesToTheEnd(filePath: string): Promise<boolean> {
  try {
    await sharp(filePath, { failOn: 'truncated' }).resize(16, 16, { fit: 'inside' }).toBuffer();
    return true;
  } catch {
    return false;
  }
}

/**
 * ★ 中身が画像の形でなければ断る (2026-11-02)。アシスタントが自分で作ったロゴを send_image で送り、
 *   先頭に PNG の印の無い 300KB が「画像」として投稿された (サムネイルも作れず、画面で壊れて見えた)。
 *   send_image (tealus-mcp) は base64 を確かめずに変換し、送る種類も名前によらず image/png なので、ここで見る
 */
async function rejectUnreadableImage(file: Express.Multer.File, res: Response): Promise<boolean> {
  const head = Buffer.alloc(16);
  const fh = await fs.promises.open(file.path, 'r').catch(() => null);
  if (fh) { try { await fh.read(head, 0, 16, 0); } finally { await fh.close(); } }
  if (fh && looksLikeImage(head) && await decodesToTheEnd(file.path)) return false;
  await fs.promises.unlink(file.path).catch(() => {});
  res.status(400).json({ error: '画像として読めません (中身が画像の形でないか、途中で切れています。使えるのは JPEG・PNG・GIF・WebP・AVIF)。base64 なら data: の前置きを外して全部を渡し、SVG や文書はファイルとして送ってください' });
  return true;
}

interface BotAttachmentKind {
  /** 口の名前 (記録用) */
  name: 'push-image' | 'push-file';
  /** ファイルが無いときの文 */
  missingFile: string;
  /** 画像として読めるかを見るか */
  checkImage: (file: Express.Multer.File) => boolean;
  /** 投稿の type と置き場のフォルダ */
  typeOf: (file: Express.Multer.File) => { type: string; subdir: string };
  /** 通知の本文 (説明文が無いとき) */
  pushBody: (file: Express.Multer.File) => string;
  /** docs/07 の経路の番号 (付随処理の理由に書く) */
  webhookOff: string;
}

/**
 * bot の画像・ファイルの投稿 (push-image / push-file) の共通の中身 (改善ループ 63、#649 A-1)。
 * ★ 以前は 2 本の写しで、片方だけ直して漏れたことが 2 回 (#548 サムネイル 5625ce2b・改善ループ 40 画像の検査 d4a618e2)。
 * ★ DB の接続はここで 1 回だけ返す (メンバーでないとき 2 回返して例外になっていた)。
 *   断ったときに受け取ったファイルを消すのは discardUploadOnFailure (upload.mts) の仕事
 */
function postBotAttachment(kind: BotAttachmentKind) {
  return async (req: Request, res: Response) => {
    const { room_id, content } = req.body as { room_id?: string; content?: string };
    const userId = req.user!.id;
    const file = req.file;

    if (!room_id) return res.status(400).json({ error: 'room_id は必須です' });
    if (!file) return res.status(400).json({ error: kind.missingFile });
    // ★ 12-05 小野さん判断: 人に頼まれたアシスタント (依頼した人の印つき) が渡せるのは成果物の種類だけ (services/deliverableFile.mts)。
    //   ほかの機械の添付は今までどおり。断ったファイルは discardUploadOnFailure が消す
    if (kind.name === 'push-file' && requesterOf(res) && !isDeliverableName(decodeFileName(file.originalname))) {
      return res.status(400).json({ error: notDeliverableMessage(decodeFileName(file.originalname)) });
    }
    if (await rejectLongCaption(content, file, res)) return;
    if (kind.checkImage(file) && await rejectUnreadableImage(file, res)) return;

    const member = await isRoomMember(room_id, userId)
      .catch((err: unknown) => { logger.error(`Bot ${kind.name} member check error:`, err); return null; });
    if (member === null) return res.status(500).json({ error: E.SERVER_ERROR });
    if (!member) return res.status(403).json({ error: NOT_MEMBER });

    const { type, subdir } = kind.typeOf(file);
    const client = await pool.connect();
    let message: MessageRow;
    let media: MediaRow;
    try {
      await client.query('BEGIN');
      const msgResult = await client.query<MessageRow>(
        `INSERT INTO messages (room_id, sender_id, content, type)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [room_id, userId, content || null, type]
      );
      message = msgResult.rows[0];
      // ★ #548 画像・動画ならサムネイルと寸法も (アシスタントの画像は push-file を通る。以前は 30 日で 93% が原寸のまま一覧に出ていた)
      // ★ 改善ループ 152: 画像として受けた添付 (push-image。中身が画像なのは確かめ済み) は、種類の名乗りが画像でなくてもサムネイルと寸法を作る
      const { width, height, thumbnailPath } = await mediaExtras(file.path, file.mimetype, { tag: '[bot push]', isImage: type === 'image' });   // push-image / push-file で共通 (#548)
      const mediaResult = await client.query<MediaRow>(
        `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, width, height, thumbnail_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [message.id, `${subdir}/${file.filename}`, decodeFileName(file.originalname), file.mimetype, file.size, width, height, thumbnailPath]
      );
      media = mediaResult.rows[0];
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logger.error(`Bot ${kind.name} error:`, err);
      return res.status(500).json({ error: E.SERVER_ERROR });
    } finally {
      client.release();
    }

    // ★ 付随処理は announcePost から (docs/07 §5.1)。投稿はもう済んでいるので、ここで失敗しても 201 を返す
    //   (以前は try の中で、失敗すると投稿済みなのに 500 を返していた)
    try {
    await announcePost({
      roomId: room_id,
      emit: {
        ...message,
        sender_display_name: req.user!.display_name,
        sender_avatar_url: req.user!.avatar_url,
        media: [media],
      },
      // #463 機械の投稿の通知 (ルームの管理者が選んだルームだけ)。失敗しても投稿は止めない
      push: { kind: 'machine', post: {
        roomId: room_id, senderId: userId, senderName: req.user!.display_name, messageId: message.id,
        body: content?.trim() ? content.trim().slice(0, 100) : kind.pushBody(file),
      } },
      webhook: { kind: 'off', reason: kind.webhookOff },
      preview: { kind: 'off', reason: '不明 (docs/07 §3.2)。プレビューが付くのは #1 と #13 だけ' },
    });
    } catch (err) {
      logger.error(`Bot ${kind.name} announce error:`, err);
    }

    logger.info(`Bot ${kind.name}: ${req.user!.display_name} → room ${room_id}${kind.name === 'push-file' ? ` (${decodeFileName(file.originalname)})` : ''}`);
    res.status(201).json({ message, media: [media] });
  };
}

/**
 * POST /api/bot/push-image
 * Send an image message to a room
 */
router.post('/push-image', upload.single('image'), discardUploadOnFailure, uploadSizeError, rejectOversizedUpload, requireUuidRoomId, scopeByRoom('body'), postBotAttachment({
  name: 'push-image',
  missingFile: '画像ファイルが添付されていません',
  checkImage: () => true,
  // ★ 改善ループ 149: 置き場は受け取るときに種類の名乗りで決まる (upload.mts の getSubdir)。以前はここで images と決め打ちにしていて、
  //   名乗りが画像でない画像 (application/octet-stream) は files/ に置かれるのに DB は images/ を指した (開けない添付になる)
  typeOf: (file) => ({ type: 'image', subdir: getSubdir(file.mimetype) }),
  pushBody: () => '📷 写真',
  webhookOff: '意図 (docs/07 §3.1 #6、2026-10-02 利用者判断)。60 日 2,883 件で行頭の @ は 0 件。付けると応答モード all の部屋や DM でボットが画像を置いただけで AI が反応する',
}));

/**
 * POST /api/bot/push-file
 * Send a file (any mime type) message to a room (#244)
 *
 * Use case: agent が OCR 結果や生成 text を file として user に届ける。
 * Image / video は existing /push-image, /media path に lateral OK だが、
 * text / pdf 等の attached file は本 endpoint で。
 */
router.post('/push-file', upload.single('file'), discardUploadOnFailure, uploadSizeError, rejectOversizedUpload, requireUuidRoomId, scopeByRoom('body'), postBotAttachment({
  name: 'push-file',
  missingFile: 'ファイルが添付されていません',
  // ★ 種類が image/* なら画像の投稿になるので、push-image と同じく読めるかを見る (改善ループ 40)。
  //   send_text_as_file は種類を呼び手が決められるので、ここを通らないと 11-02 と同じ壊れた画像が出せた
  checkImage: (file) => getMessageType(file.mimetype) === 'image',
  // mime に応じて type 判定 (image/video は専用 type、それ以外は 'file')
  typeOf: (file) => ({ type: getMessageType(file.mimetype), subdir: getSubdir(file.mimetype) }),
  pushBody: (file) => `📎 ${decodeFileName(file.originalname)}`,
  webhookOff: '意図 (docs/07 §3.1 #7、2026-10-02 利用者判断)。#6 と同じ',
}));

/**
 * GET /api/bot/messages?room_id=xxx&since=timestamp
 *   &include_transcription=true|false (default true)
 *   &include_raw=true|false (default false)
 *
 * Voice transcription verbosity (#219):
 *   include_transcription=false              → { id, status, version }
 *   default (true) + include_raw=false       → { id, status, version, formatted_text }
 *   true + include_raw=true                  → { id, status, version, formatted_text, raw_text }
 */
router.get('/messages', scopeByRoom('query'), async (req, res) => {
  const { room_id, since, limit, include_transcription, include_raw } = req.query as {
    room_id?: string; since?: string; limit?: string | number;
    include_transcription?: string; include_raw?: string;
  };
  const userId = req.user!.id;

  if (!room_id) {
    return res.status(400).json({ error: 'room_id は必須です' });
  }

  const includeTranscription = include_transcription !== 'false';
  const includeRaw = include_raw === 'true';
  const parsedLimit = parseBotMessagesLimit(limit);   // #373 既定 20・1〜100 (services/botMessagesQuery.mts)

  try {
    // Check membership
    if (!(await isRoomMember(room_id, userId))) return res.status(403).json({ error: NOT_MEMBER });

    // ★ since があれば limit は効かせない (#373 方針 A)。組み立ては services/botMessagesQuery.mts (改善ループ 125)
    const { query, params } = buildBotMessagesQuery({ roomId: room_id, since, limit: parsedLimit });

    const result = await pool.query<BotMessageListRow>(query, params);
    const messages = result.rows;

    // リアクションを集約して各メッセージに付与 (#324: agent が reaction 有無で絞れるように)。
    // 1 クエリでまとめて取得 (N+1 回避)。形は client と同じ emoji 集約 [{emoji, count}]。
    if (messages.length > 0) {
      const ids = messages.map(m => m.id);
      const rx = await pool.query<ReactionAggRow>(
        `SELECT message_id, emoji, COUNT(*)::int AS count
         FROM message_reactions
         WHERE message_id = ANY($1::uuid[])
         GROUP BY message_id, emoji
         ORDER BY MIN(created_at)`,
        [ids]
      );
      const byMsg = new Map<string, { emoji: string; count: number }[]>();
      for (const r of rx.rows) {
        if (!byMsg.has(r.message_id)) byMsg.set(r.message_id, []);
        byMsg.get(r.message_id)!.push({ emoji: r.emoji, count: r.count });
      }
      for (const m of messages) {
        m.reactions = byMsg.get(m.id) || [];
      }
    }

    // 音声メッセージに文字起こしを付加 (verbosity 制御 #219)
    const selectList = transcriptionColumns(includeTranscription, includeRaw);

    // ★ 11-26 (小野さん判断 Q3): 音声 1 件ごとに 1 回引いていたのを、最新版をまとめて 1 回で引く (中身は同じ)
    const voiceIds = messages.filter((m) => m.type === 'voice').map((m) => m.id);
    if (voiceIds.length > 0) {
      const trans = await pool.query<TranscriptionVerbosityRow & { __message_id: string }>(
        latestTranscriptionsQuery(selectList), [voiceIds],
      );
      const byMsg = new Map(trans.rows.map(({ __message_id, ...row }) => [__message_id, row]));
      for (const msg of messages) {
        const t = byMsg.get(msg.id);
        if (t) msg.transcription = t;
      }
    }

    // ★ #490 返信先の要点を添える。reply_to の ID だけだと AI は引用元を引き直さない
    //   (2026-10-04 に日付の無い返信を聞き返した)。★ 同じ部屋の返信先だけ (読めない部屋の本文を漏らさない)
    const replyIds = [...new Set(messages.map((m) => m.reply_to).filter((id): id is string => !!id))];
    const replies = new Map<string, BotReplyExcerpt>();
    if (replyIds.length > 0) {
      const rr = await pool.query<{ id: string; sender_display_name: string; type: string; content: string | null; is_deleted: boolean; created_at: Date }>(
        `SELECT p.id, u.display_name AS sender_display_name, p.type, p.is_deleted, p.created_at,
                COALESCE(p.content, vt.formatted_text, vt.raw_text) AS content
         FROM messages p
         JOIN users u ON u.id = p.sender_id
         ${latestTranscriptionLateral('p')}
         WHERE p.id = ANY($1::uuid[]) AND p.room_id = $2`,
        [replyIds, room_id]
      );
      for (const r of rr.rows) {
        const text = r.is_deleted ? null : r.content;
        replies.set(r.id, {
          id: r.id,
          sender_display_name: r.sender_display_name,
          type: r.type,
          content: text && text.length > REPLY_EXCERPT_CHARS ? `${text.slice(0, REPLY_EXCERPT_CHARS)}…` : text,
          is_deleted: r.is_deleted,
          created_at_local: formatLocalTime(r.created_at),
        });
      }
    }
    for (const m of messages) {
      m.reply_to_message = m.reply_to ? replies.get(m.reply_to) ?? null : null;
    }

    // ★ #485-1 共有 MCP の get_messages はこの口。AI が UTC を書き写さないよう、サーバーの時間帯で読める時刻を添える
    res.json({ messages: messages.map((m) => ({ ...m, created_at_local: formatLocalTime(m.created_at) })) });
  } catch (err) {
    logger.error('Bot messages error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/bot/messages/:id/media
 * Bot がアクセス可能なメッセージのメディア (image / video / voice) を base64 で取得。
 * MCP / AI クライアントから「画像を見る」「音声を取得する」用途。
 *
 * Response:
 *   { message_id, type, mime_type, file_name, file_size, data_base64,
 *     transcription? (voice 時) }
 *
 * 制限: ファイル単位 10MB (それ以上は data 省略、メタのみ)。
 */
const BOT_MEDIA_MAX_SIZE = 10 * 1024 * 1024;

/** GET /messages/:id/media の response 形 (error / data_base64 / transcription は条件付き) */
interface BotMediaResponse {
  message_id: string;
  type: string;
  media_count: number;
  media: { index: number; file_name: string; mime_type: string; file_size: number }[];
  index: number;
  mime_type: string;
  file_name: string;
  file_size: number;
  error?: string;
  data_base64?: string;
  transcription?: TranscriptionTextRow;
}

router.get('/messages/:id/media', scopeByMessage, requireUuidId, async (req, res) => {
  const messageId = String(req.params.id);
  const userId = req.user!.id;

  try {
    // 1. メッセージ meta
    const msgRes = await pool.query<Pick<MessageRow, 'id' | 'type' | 'room_id' | 'is_deleted'>>(
      'SELECT id, type, room_id, is_deleted FROM messages WHERE id = $1',
      [messageId]
    );
    if (msgRes.rows.length === 0) {
      return res.status(404).json({ error: 'メッセージが見つかりません' });
    }
    const msg = msgRes.rows[0];
    if (msg.is_deleted) {
      return res.status(410).json({ error: 'メッセージは削除されています' });
    }

    // 2. Bot のルーム所属確認
    if (!(await isRoomMember(msg.room_id, userId))) return res.status(403).json({ error: NOT_MEMBER });

    // 3. media 一覧 (#316: 複数添付対応)。
    // 安定順 = created_at, id。message_media.id は random UUID、複数アップロードは単一
    // transaction で created_at も同一のため「真の挿入順」は復元不可（position カラムが要る）。
    // ここでは「安定した順序」を保証（全枚を index で逐次取得できれば要件は満たす）。
    const mediaRes = await pool.query<Pick<MediaRow, 'file_path' | 'file_name' | 'mime_type' | 'file_size'>>(
      `SELECT file_path, file_name, mime_type, file_size
       FROM message_media WHERE message_id = $1
       ORDER BY created_at ASC, id ASC`,
      [messageId]
    );
    if (mediaRes.rows.length === 0) {
      return res.status(404).json({ error: 'このメッセージにメディアはありません' });
    }
    const mediaCount = mediaRes.rows.length;

    // 4. index 解釈 (default 0、範囲外は 400 で honest に返す)
    const parsed = parseInt(req.query.index as string, 10);
    const idx = Number.isNaN(parsed) ? 0 : parsed;
    if (idx < 0 || idx >= mediaCount) {
      return res.status(400).json({ error: `index が範囲外です (0..${mediaCount - 1})` });
    }
    const sel = mediaRes.rows[idx];

    const filePath = path.join(MEDIA_ROOT, sel.file_path);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'ファイルが存在しません' });
    }

    const response: BotMediaResponse = {
      message_id: msg.id,
      type: msg.type,
      // #316: 複数添付の総数 + 全件メタ (base64 なし)。index で逐次本体取得。
      media_count: mediaCount,
      media: mediaRes.rows.map((m, i) => ({
        index: i,
        file_name: m.file_name,
        mime_type: m.mime_type,
        file_size: parseInt(m.file_size),
      })),
      index: idx,
      mime_type: sel.mime_type,
      file_name: sel.file_name,
      file_size: parseInt(sel.file_size),
    };

    if (parseInt(sel.file_size) > BOT_MEDIA_MAX_SIZE) {
      response.error = `ファイルサイズが上限 (${BOT_MEDIA_MAX_SIZE / 1024 / 1024}MB) を超えています。data_base64 は省略。`;
      // ★ #646 動画・音声は中身 (話した内容) を文字起こしで取れる。朝礼の議事録トリガーで AI が 33〜72MB の動画を取りに来て、
      //   この文面だけを受けて transcribe_media に寄り道していた (10-15〜11-07 で 16 件)。道具はこの文面をそのまま AI に渡す
      // ★ 改善ループ 142: transcribe_media が受けるのは音声メッセージと動画だけ。添付の mp3 などは file 型で 400 になり、
      //   この案内のとおりに呼んだ AI が行き止まりになった
      if (/^video\//.test(sel.mime_type || '')) {
        response.error += ' 動画の内容 (話している内容) は transcribe_media(message_id) で文字起こしを取ってください。';
      } else if (/^audio\//.test(sel.mime_type || '')) {
        response.error += ' 添付の音声ファイルは文字起こしできません (transcribe_media は音声メッセージと動画だけ)。内容が要るなら投稿した人に聞いてください。';
      }
    } else {
      // ★ 非同期で読む (改善ループ 13 回目)。apps の画像取得が 1 日 7 千回あり、10MB の動画なら同期の間は全員が止まる
      const buffer = await fs.promises.readFile(filePath);
      response.data_base64 = buffer.toString('base64');
    }

    // 音声メッセージは文字起こしも一緒に返す (voice は単一 media)
    if (msg.type === 'voice') {
      const latest = await getLatestTranscription(messageId);
      if (latest) {
        response.transcription = { raw_text: latest.raw_text, formatted_text: latest.formatted_text, status: latest.status };
      }
    }

    res.json(response);
  } catch (err) {
    logger.error('Bot get media error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/bot/messages/:id/transcribe
 * メッセージ (voice / video / audio) を文字起こし、結果を JSON で返す。
 *
 * - 既存 cached (status='done') があれば即返却 (`cached: true`)
 * - cache 無 or `force_retranscribe=true` の場合、新 version で transcribe + format を **同期実行** して text 返却
 * - video は内部で ffmpeg -vn で audio 抽出 (Whisper API 25MB 上限対策)
 *
 * Body: { force_retranscribe?: boolean }
 * Response: { status, message_type, formatted_text, raw_text, language, cached, model, version }
 *
 * #271 (per-room MCP + light_prompt.md tuning pattern reference) follow-up、
 * 案 B (tealus-mcp `transcribe_media` MCP tool) の server-side 実装。
 */
/** 最新の済んだ文字起こしを、POST transcribe の cached の返事の形で。無ければ null (GET .../transcription と共用) */
async function cachedTranscription(messageId: string, messageType: string) {
  const cached = await pool.query<TranscriptionTextRow & { version: number }>(
    `SELECT raw_text, formatted_text, status, version
     FROM voice_transcriptions
     WHERE message_id = $1 AND status = 'done'
     ORDER BY version DESC LIMIT 1`,
    [messageId]
  );
  if (cached.rows.length === 0) return null;
  return {
    status: 'done',
    message_type: messageType,
    formatted_text: cached.rows[0].formatted_text,
    raw_text: cached.rows[0].raw_text,
    language: 'ja',
    cached: true,
    model: process.env.WHISPER_MODEL || 'gpt-4o-mini-transcribe',
    version: cached.rows[0].version,
  };
}

/**
 * GET /api/bot/messages/:id/transcription — 文字起こしを読むだけ (12-16、#692 LH)。
 * ★ POST .../transcribe は無ければ文字起こしして書くので、LH の書かない鍵では流せない。この口は読むだけ:
 *   あれば POST の cached と同じ形、無ければ { status: 'none' } (文字起こしは始めない)
 */
router.get('/messages/:id/transcription', scopeByMessage, requireUuidId, async (req, res) => {
  const messageId = String(req.params.id);
  try {
    const { rows } = await pool.query<{ type: string; room_id: string; is_deleted: boolean }>(
      'SELECT type, room_id, is_deleted FROM messages WHERE id = $1', [messageId]);
    if (rows.length === 0) return res.status(404).json({ error: 'メッセージが見つかりません' });
    const msg = rows[0];
    if (msg.is_deleted) return res.status(410).json({ error: 'メッセージは削除されています' });
    if (!(await isRoomMember(msg.room_id, req.user!.id))) return res.status(403).json({ error: NOT_MEMBER });
    if (!['voice', 'video'].includes(msg.type)) {
      return res.status(400).json({ error: `${msg.type} 型には文字起こしがありません。音声メッセージ (voice) と動画 (video) のみ。`, message_type: msg.type });
    }
    const cached = await cachedTranscription(messageId, msg.type);
    res.json(cached ?? { status: 'none', message_type: msg.type });
  } catch (err) {
    logger.error('Bot transcription read error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

router.post('/messages/:id/transcribe', scopeByMessage, requireUuidId, async (req, res) => {
  const messageId = String(req.params.id);
  const userId = req.user!.id;
  const forceRetranscribe = (req.body as { force_retranscribe?: unknown } | undefined)?.force_retranscribe === true;

  try {
    // 1. メッセージ + メディア 取得
    const msgResult = await pool.query<{
      id: string;
      type: string;
      room_id: string;
      is_deleted: boolean;
      file_path: string | null;
      file_name: string | null;
      mime_type: string | null;
      file_size: string | null;
    }>(`
      SELECT m.id, m.type, m.room_id, m.is_deleted,
             mm.file_path, mm.file_name, mm.mime_type, mm.file_size
      FROM messages m
      LEFT JOIN message_media mm ON mm.message_id = m.id
      WHERE m.id = $1
    `, [messageId]);

    if (msgResult.rows.length === 0) {
      return res.status(404).json({ error: 'メッセージが見つかりません' });
    }
    const msg = msgResult.rows[0];
    if (msg.is_deleted) {
      return res.status(410).json({ error: 'メッセージは削除されています' });
    }

    // 2. Bot のルーム所属確認 (★ リファクタリングループ 11: 種類の確かめより先に。以前は後ろにあり、部屋にいない AI にも投稿の種類を返していた)
    if (!(await isRoomMember(msg.room_id, userId))) return res.status(403).json({ error: NOT_MEMBER });

    // 2b. type check (音声メッセージと動画のみ。投稿の種類に audio は無い。添付の mp3 などは file 型)
    if (!['voice', 'video'].includes(msg.type)) {
      return res.status(400).json({
        error: `${msg.type} 型はサポート対象外。音声メッセージ (voice) と動画 (video) のみ。添付の音声ファイルは文字起こしできません。`,
        message_type: msg.type,
      });
    }
    if (!msg.file_path) {
      return res.status(404).json({ error: 'このメッセージにメディアはありません' });
    }

    // 3. (ルーム所属は 2 で確かめた)

    // 4. cache check
    if (!forceRetranscribe) {
      const cached = await cachedTranscription(messageId, msg.type);
      if (cached) return res.json(cached);
    }

    // 5-6. 新しい版を pending で積む (video の場合は upload 時に自動作成されないので必須、voice は通常既存だが force_retranscribe 時に新 version 作成)
    //      版の数え方は services/transcriptionVersions の 1 か所 (リファクタリングループ 4)
    const newVersion = (await insertTranscriptionVersion(messageId, { status: 'pending', editedBy: userId })).version;

    // 7. transcribe + format を同期実行 (Bot endpoint は MCP からの synchronous call を想定)
    const isVideo = msg.type === 'video';
    const rawText = await transcribeMessage(messageId, msg.file_path, {
      io: null,           // headless 経路、Socket.IO emit 抑制
      roomId: null,       // 同上、webhook fire も抑制 (MCP からの再 query は cache hit するため不要)
      version: newVersion,
      isVideo,
      messageType: msg.type,
    });

    if (rawText === null) {
      // transcribe または format 失敗、status は既に 'error' に更新済
      return res.status(503).json({
        error: '文字起こしに失敗しました',
        status: 'error',
        message_type: msg.type,
        version: newVersion,
      });
    }

    // 8. 最新の row を取得 (formatted_text 含む)
    const finalResult = await pool.query<TranscriptionTextRow>(
      `SELECT raw_text, formatted_text, status
       FROM voice_transcriptions
       WHERE message_id = $1 AND version = $2`,
      [messageId, newVersion]
    );
    const final: Partial<TranscriptionTextRow> = finalResult.rows[0] || {};

    logger.info(`Bot transcribe: message ${messageId} type=${msg.type} version=${newVersion} status=${final.status}`);

    res.json({
      status: final.status || 'done',
      message_type: msg.type,
      formatted_text: final.formatted_text || null,
      raw_text: final.raw_text || null,
      language: 'ja',
      cached: false,
      model: process.env.WHISPER_MODEL || 'gpt-4o-mini-transcribe',
      version: newVersion,
    });
  } catch (err) {
    logger.error('Bot transcribe error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/bot/messages/:id/edit-history
 * メッセージの編集履歴 (text edits + voice/video transcription versions) を統合返却。
 *
 * 動機: organon class の daily cycle で raw STT vs user-corrected pair を直接観察できるようにする
 * (= 5/24 user 提案、別 mining script (= server/scripts/mine_transcription_aliases.js) の自動化代替)。
 *
 * Response:
 *   {
 *     message_id, type, is_edited, room_id, sender_id, created_at,
 *     current_content,                        // 現 message.content (text/file 系)
 *     text_edit_history: [                    // message_edits table、新しい順
 *       { version, content, edited_by, created_at }, ...
 *     ],
 *     voice_transcription_versions: [         // voice_transcriptions table、version 昇順
 *       { version, raw_text, formatted_text, status, edited_by, created_at }, ...
 *     ]
 *   }
 *
 * 認可: Bot が message の room の member であること (= 他 bot endpoint と同 pattern)。
 */
router.get('/messages/:id/edit-history', scopeByMessage, requireUuidId, async (req, res) => {
  const messageId = String(req.params.id);
  const userId = req.user!.id;

  try {
    // メッセージ + ルーム所属を一括チェック
    const msgResult = await pool.query<Pick<MessageRow, 'id' | 'type' | 'room_id' | 'sender_id' | 'content' | 'is_edited' | 'is_deleted' | 'created_at'>>(`
      SELECT id, type, room_id, sender_id, content, is_edited, is_deleted, created_at
      FROM messages
      WHERE id = $1
    `, [messageId]);
    if (msgResult.rows.length === 0) {
      return res.status(404).json({ error: 'メッセージが見つかりません' });
    }
    const msg = msgResult.rows[0];
    if (msg.is_deleted) {
      return res.status(410).json({ error: 'メッセージは削除されています' });
    }

    if (!(await isRoomMember(msg.room_id, userId))) return res.status(403).json({ error: NOT_MEMBER });

    // text edit history (message_edits table、新しい順)
    const editsResult = await pool.query<{
      version: number;
      content: string;
      edited_by: string;
      created_at: Date;
    }>(`
      SELECT version, content, edited_by, created_at
      FROM message_edits
      WHERE message_id = $1
      ORDER BY version DESC
    `, [messageId]);

    // voice/video transcription versions (voice_transcriptions table、version 昇順)
    const transResult = await pool.query<{
      version: number;
      raw_text: string | null;
      formatted_text: string | null;
      status: string;
      edited_by: string | null;
      created_at: Date;
    }>(`
      SELECT version, raw_text, formatted_text, status, edited_by, created_at
      FROM voice_transcriptions
      WHERE message_id = $1
      ORDER BY version ASC
    `, [messageId]);

    res.json({
      message_id: msg.id,
      type: msg.type,
      room_id: msg.room_id,
      sender_id: msg.sender_id,
      is_edited: msg.is_edited,
      created_at: msg.created_at,
      created_at_local: formatLocalTime(msg.created_at),
      // ★ 改善ループ 139: 音声・動画は本文が空。道具の説明 (1 件の全文は current_content) に合わせ、最新の文字起こしを入れる
      //   やり直し中・失敗の新しい版は本文が空なので、本文のある最後の版を使う (改善ループ 140)
      // ★ 改善ループ 142: 本文そのもの (音声なら添えた文、無ければ null)。部分置換で直す道具 (edit_message) はこちらを使う。
      //   current_content (音声は文字起こし) を元にすると、音声の文字起こしが本文として書き込まれてしまう
      text_content: msg.content || null,
      current_content: msg.content || [...transResult.rows].reverse().map((v) => v.formatted_text || v.raw_text).find(Boolean) || null,
      text_edit_history: editsResult.rows,
      voice_transcription_versions: transResult.rows,
    });
  } catch (err) {
    logger.error('Bot edit-history error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/bot/search
 * AI / MCP クライアント向けの横断検索 endpoint。
 *
 * 仕様: #194 (https://github.com/gamasenninn/tealus/issues/194)
 *
 * - q なし: 単一 SELECT (btree index、~2ms)
 * - q あり: UNION + tag_match CTE (GIN trigram index、~15ms)
 * - 6 種 narrowing filter (q / room_id / sender_id / since / tag_names / type) のいずれか必須
 * - room_members JOIN で Bot の所属 room のみ可視
 */

// 抜粋づくりと LIKE の逃がしは services/searchSnippet.mts (改善ループ 120 で出した)

/** GET /search の結果行 (Case 1 / Case 2 両 path 共通の SELECT 列) */
interface SearchResultRow {
  id: string;
  dm_partner_name?: string | null;   // ★ 改善ループ 165: 個別トークの相手
  room_id: string;
  sender_id: string;
  content: string | null;
  type: string;
  created_at: Date;
  sender_display_name: string;
  room_name: string | null;
  room_type: string;
  transcription_formatted: string | null;
  transcription_raw: string | null;
}

/**
 * 検索の since / until が日付として読めるか (改善ループ 165・167)。年から始まる形で、月日が実在すること
 * (「2026-02-30」は JS では 3 月に繰り上がって通るが、DB では落ちて 500 になっていた)
 */
export function isReadableDate(v: string): boolean {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(v);
  if (!m || Number.isNaN(Date.parse(v))) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

router.get('/search', async (req, res) => {
  const {
    q, room_id, sender_id, type, tag_names, is_done,
    since, until, has_reaction, limit = 10, offset = 0,
  } = req.query as {
    q?: string; room_id?: string; sender_id?: string; type?: string;
    tag_names?: string; is_done?: string | boolean; since?: string; until?: string;
    has_reaction?: string | boolean; limit?: string | number; offset?: string | number;
  };
  const userId = req.user!.id;
  const tagNameList = tag_names
    ? tag_names.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  // バリデーション: 6 種 narrowing filter のいずれか必須
  // ★ #543 ID の形を確かめる (壊れた ID は DB の変換で落ちて 500 になっていた)
  for (const v of [room_id, sender_id]) if (v && !isUuid(v)) return res.status(400).json({ error: badIdMessage(String(v)) });
  const hasFilter = !!(q || room_id || sender_id || since || tagNameList.length > 0 || type);
  if (!hasFilter) {
    return res.status(400).json({
      error: 'q / room_id / sender_id / since / tag_names / type のうち少なくとも 1 つ必須',
    });
  }
  if (q && q.length > 500) {
    return res.status(400).json({ error: 'q は 500 文字以下' });
  }
  // ★ 改善ループ 165: 日付として読めない since / until は DB の変換で落ちて 500「サーバーエラー」になり、
  //   AI は自分の書き方が原因と分からず障害と読んでいた。先に確かめて理由を返す
  for (const [name, v] of [['since', since], ['until', until]] as const) {
    // 年から始まる形だけ (「12-13」は JS では読めても DB では読めない)
    if (v && !isReadableDate(String(v))) {
      return res.status(400).json({ error: `${name} は日付として読めません (例: 2026-12-13 か 2026-12-13T09:00:00+09:00)` });
    }
  }

  const parsedLimit = parseLimit(limit, 10, 50);
  const parsedOffset = parseOffset(offset);   // ★ 改善ループ 146: 上限つきの 1 か所へ
  const escapedQ = q ? escapeLike(q.trim()) : null;

  try {
    const { query, params } = buildBotSearchQuery({
      userId, roomId: room_id, requester: requesterOf(res), hideLocalOnly: hidesLocalOnly(res), senderId: sender_id, type,
      since, until, hasReaction: has_reaction, tagNames: tagNameList, isDone: is_done,
      escapedQ, limit: parsedLimit, offset: parsedOffset,
    });   // SQL の組み立ては services/botSearchQuery.mts (改善ループ 121)

    logger.debug(`bot search: q=${q ? `<${String(q).length} 字>` : ''} room=${room_id || 'all'} sender=${sender_id || ''} type=${type || ''} tags=${tagNameList.join(',') || ''} since=${since || ''} until=${until || ''}`);

    const result = await pool.query<SearchResultRow>(query, params);
    const rows = result.rows;
    const hasMore = rows.length > parsedLimit;
    const trimmed = hasMore ? rows.slice(0, parsedLimit) : rows;

    const results = trimmed.map((r) => {
      const text = r.content || r.transcription_formatted || r.transcription_raw || null;
      return {
        message_id: r.id,
        room_id: r.room_id,
        room_name: r.room_type === 'direct' ? (r.dm_partner_name || r.sender_display_name) : r.room_name,   // ★ 改善ループ 165: 個別トークは相手の名前
        sender_id: r.sender_id,
        sender_display_name: r.sender_display_name,
        type: r.type,
        created_at: r.created_at,
        // ★ サーバーの時間帯の時刻も添える (get_messages の #485-1 と同じ。改善ループ 38、検索には無かった)
        created_at_local: formatLocalTime(r.created_at),
        snippet: buildSnippet(text, q),
      };
    });

    res.json({
      results,
      has_more: hasMore,
      next_offset: hasMore ? parsedOffset + parsedLimit : null,
    });
  } catch (err) {
    logger.error('Bot search error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/bot/tags?limit=N
 * Bot がメンバーである全 room の tag 一覧を usage 順で集計して返す。
 *
 * #254: LLM (MCP 経由) が tag 名を discovery するための endpoint。
 * client api.js の `/api/tags/all` (user JWT) と同 SQL、bot JWT scope。
 *
 * Response: { tags: [{ name, is_todo, total_usage }] }
 */
router.get('/tags', async (req, res) => {
  const userId = req.user!.id;
  const limit = parseLimit(req.query.limit, 30, 100);

  try {
    res.json({ tags: await listTagUsage(userId, limit, requesterOf(res), hidesLocalOnly(res)) });   // ★ 人の口と同じ 1 つ (構造改善 6-1)
  } catch (err) {
    logger.error('Bot tag list error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * PATCH /api/bot/messages/:id/tags/:tag_name/done
 * メッセージに付いた特定タグの完了状態 (is_done) を更新する。
 *
 * 仕様: #197 (https://github.com/gamasenninn/tealus/issues/197)
 *
 * - tag_name で room 内のタグを名前検索 → tag_id 解決
 * - Bot のルーム所属検証
 * - TODO 系タグ (is_todo=true) のみ意味を持つが、本 endpoint は is_todo を問わず更新する
 *   (general タグの is_done は schema 上存在するがほぼ未使用、責任は呼び出し側)
 *
 * Body: { is_done: boolean }
 */
router.patch('/messages/:id/tags/:tag_name/done', scopeByMessage, requireUuidId, async (req, res) => {
  const messageId = String(req.params.id);
  const tagName = String(req.params.tag_name);
  const userId = req.user!.id;
  const { is_done } = req.body as { is_done?: unknown };

  if (typeof is_done !== 'boolean') {
    return res.status(400).json({ error: 'is_done (boolean) は必須です' });
  }

  try {
    // メッセージの所属ルーム取得 + 所属検証
    const msgRes = await pool.query<{ room_id: string }>(
      `SELECT m.room_id FROM messages m
       JOIN room_members rm ON rm.room_id = m.room_id AND rm.user_id = $1
       WHERE m.id = $2 AND NOT m.is_deleted`,
      [userId, messageId]
    );
    if (msgRes.rows.length === 0) {
      return res.status(404).json({ error: 'メッセージが見つかりません (or 非メンバー)' });
    }
    const roomId = msgRes.rows[0].room_id;

    // タグ名 → tag_id 解決 (room スコープ)
    const tagRes = await pool.query<{ id: string }>(
      `SELECT id FROM tags WHERE room_id = $1 AND name = $2`,
      [roomId, tagName]
    );
    if (tagRes.rows.length === 0) {
      return res.status(404).json({ error: `タグ "${tagName}" がこのルームに存在しません` });
    }
    const tagId = tagRes.rows[0].id;

    // is_done 更新
    const updateRes = await pool.query(
      `UPDATE message_tags SET is_done = $1
       WHERE message_id = $2 AND tag_id = $3`,
      [is_done, messageId, tagId]
    );
    if (updateRes.rowCount === 0) {
      return res.status(404).json({ error: 'このメッセージにそのタグは付与されていません' });
    }

    res.json({ success: true, message_id: messageId, tag_name: tagName, is_done });
    await announceMessageTags(messageId, roomId);   // ★ #496 ボットが完了にしたときも部屋に知らせる
  } catch (err) {
    logger.error('Bot mark tag done error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** GET /unread の行 (messages + sender/room JOIN 列)。voice の content は後段で transcription に差し替え */
interface UnreadRow {
  id: string;
  room_id: string;
  sender_id: string;
  content: string | null;
  type: string;
  created_at: Date;
  sender_display_name: string;
  room_name: string | null;
  room_type: string;
}

/**
 * GET /api/bot/unread?room_id=optional
 * Get unread messages across all rooms or a specific room
 */
router.get('/unread', scopeByRoom('query'), async (req, res) => {
  const { room_id } = req.query as { room_id?: string };
  const userId = req.user!.id;

  try {
    // ★ メンバーでなければ読ませない (以前は部屋の ID だけで、どの部屋の未読も読めた)
    if (room_id && !(await isRoomMember(room_id, userId))) {
      return res.status(403).json({ error: 'このルームのメンバーではありません' });
    }
    // SQL は botMessagesQuery.mts (改善ループ 133)
    const { query, params } = buildBotUnreadQuery({
      userId, roomId: room_id || undefined, requester: requesterOf(res) ?? null,
      requesterCondition: requesterRoomCondition('m.room_id', 2, hidesLocalOnly(res)),
    });

    const result = await pool.query<UnreadRow>(query, params);

    // 音声は本文を文字起こしの最新版 (整形 → 無ければ生) に差し替える。
    // ★ #664 音声 1 件ごとに 1 回引いていたのを、GET /messages (11-26 Q3) と同じくまとめて 1 回で引く (中身は同じ)
    const voiceIds = result.rows.filter((m) => m.type === 'voice').map((m) => m.id);
    if (voiceIds.length > 0) {
      const trans = await pool.query<{ __message_id: string; formatted_text: string | null; raw_text: string | null }>(
        latestTranscriptionsQuery('formatted_text, raw_text'), [voiceIds],
      );
      const byMsg = new Map(trans.rows.map((t) => [t.__message_id, t]));
      for (const msg of result.rows) {
        const t = byMsg.get(msg.id);
        if (t) msg.content = t.formatted_text || t.raw_text || msg.content;
      }
    }

    // ★ search / edit-history / get_messages と同じく日本時間を添える (改善ループ 39、c2d3658 の取り残し)
    res.json({ messages: result.rows.map((m) => ({ ...m, created_at_local: formatLocalTime(m.created_at) })) });
  } catch (err) {
    logger.error('Bot unread error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/bot/mark-read
 * Mark messages as read
 */
router.post('/mark-read', async (req, res) => {
  const { message_ids } = req.body as { message_ids?: unknown };
  const userId = req.user!.id;

  if (!message_ids || !Array.isArray(message_ids) || message_ids.length === 0) {
    return res.status(400).json({ error: 'message_ids は必須です' });
  }

  try {
    // Find the latest message and its room
    // ★ 自分がメンバーの部屋のメッセージだけ (以前はどの部屋の既読位置でも書けた)
    // ★ 改善ループ 139: count は実際に効いた件数。以前は渡した件数をそのまま返し、入っていない部屋の ID を混ぜても全部済んだように見えた
    const found = await pool.query<Pick<MessageRow, 'id' | 'room_id' | 'created_at'>>(
      `SELECT m.id, m.room_id, m.created_at FROM messages m
       JOIN room_members rm ON rm.room_id = m.room_id AND rm.user_id = $2
       WHERE m.id = ANY($1::uuid[])
       ORDER BY m.created_at DESC`,
      [[...new Set(message_ids.filter(isUuid))], userId]
    );

    // 部屋ごとに、いちばん新しい 1 件まで既読位置を進める (以前は全体で 1 件 = 1 部屋だけ進んだ)
    const seen = new Set<string>();
    for (const { id, room_id, created_at } of found.rows) {
      if (seen.has(room_id)) continue;
      seen.add(room_id);
      // ★ 改善ループ 69 / 143: 人の既読 (routes/read.mts) と同じく、位置が動いた範囲の「既読 N」を部屋へ配る。
      //   以前は進めるだけで配らず、142 で配り直しが範囲だけになってから、開いている画面に bot の既読が届かなかった
      if (await markReadAndBroadcast(room_id, userId, id, created_at)) announceUnreadChanged(userId, room_id);   // 12-06: 位置が動いたときだけ
    }

    logger.info(`Bot mark-read: ${found.rows.length}/${message_ids.length} messages, ${seen.size} rooms`);
    res.json({ success: true, count: found.rows.length, ignored: new Set(message_ids).size - found.rows.length, rooms: seen.size });
  } catch (err) {
    logger.error('Bot mark-read error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** GET /rooms の行 (rooms + member_count + direct 相手の LATERAL 列) */
interface BotRoomRow {
  id: string;
  type: string;
  name: string | null;
  icon_url: string | null;
  created_at: Date;
  member_count: number;
  partner_display_name: string | null;
  partner_avatar_url: string | null;
  /** ★ 12-18 LH「外に出さない」の札 (列が無い間は null) */
  ai_local_only: boolean | null;
}

/**
 * GET /api/bot/rooms
 * List rooms the bot belongs to
 */
router.get('/rooms', async (req, res) => {
  const userId = req.user!.id;

  try {
    const result = await pool.query<BotRoomRow>(
      `SELECT r.id, r.type, r.name, r.icon_url, r.created_at,
              (SELECT COUNT(*)::int FROM room_members WHERE room_id = r.id) AS member_count,
              (to_jsonb(r) ->> 'ai_local_only')::boolean AS ai_local_only,   -- ★ 12-18 LH (docs/18 §4.9)。委譲先が札つきなら断るため。to_jsonb は列が無い間 null にするため
              partner.display_name AS partner_display_name,
              partner.avatar_url AS partner_avatar_url
       FROM rooms r
       JOIN room_members rm ON rm.room_id = r.id
       LEFT JOIN LATERAL (
         SELECT u2.display_name, u2.avatar_url
         FROM room_members rm2
         JOIN users u2 ON u2.id = rm2.user_id
         WHERE rm2.room_id = r.id AND rm2.user_id != $1
         LIMIT 1
       ) partner ON r.type = 'direct'
       WHERE rm.user_id = $1
         AND ($2::uuid IS NULL OR ${requesterRoomCondition('r.id', 2, hidesLocalOnly(res))})   -- ★ #564・★ 12-18 LH の札
       ORDER BY r.created_at DESC`,
      [userId, requesterOf(res)]
    );
    res.json({ rooms: result.rows });
  } catch (err) {
    logger.error('Bot rooms error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/bot/rooms/:id/join
 * Join a room
 */
// ★ 依頼した人のいる部屋にだけ入る (2026-10-27 小野さん判断、昨日の C の続き)。「部屋に入る」だけ絞りから漏れていて、
//   入ると「参加しました」が出て、印の無い道 (同じ口座の cc ブリッジなど) からその部屋を読めるようになっていた
router.post('/rooms/:id/join', requireUuidId, scopeByRoom('param'), async (req, res) => {
  const roomId = String(req.params.id);
  const userId = req.user!.id;

  // ★ 自分で入れるのはボットだけ (2026-09-30)。/api/bot はログインしていれば誰でも呼べるので、
  //   以前は人の利用者 (ゲストを含む) も部屋の ID だけでグループに入れた。人は招待で入る
  if (!req.user!.is_bot) {
    return res.status(403).json({ error: 'この口で部屋に入れるのはボットだけです。人の利用者は招待で入ってください。' });
  }

  try {
    // Check room exists
    const room = await pool.query<{ id: string; type: string }>(
      'SELECT id, type FROM rooms WHERE id = $1', [roomId]
    );
    if (room.rows.length === 0) {
      return res.status(404).json({ error: E.ROOM_NOT_FOUND });
    }

    // #390: 1 対 1 ルームには入れない。
    // 人間側の招待 (POST /api/rooms/:id/members) は requireGroup で既に弾いており、
    // **この経路だけが素通りだった** = 招待 UI の無いルームに、UI を通らずに第三者が入れた。
    // 実際に 2026-08-11、他 bot が room ID だけで 1 対 1 ルームに自分を追加している。
    // 副作用として member_count が 3 になり、mention 判定 (dispatcher の memberCount > 2) が
    // 黙ってグループ側に倒れ、その部屋の音声応答が止まっていた。
    if (room.rows[0].type !== 'group') {
      logger.warn(`Bot join rejected (not a group): ${req.user!.display_name} → ${roomId}`);
      return res.status(400).json({ error: E.ROOM_GROUP_ONLY });
    }

    // Join (ignore if already member)
    const inserted = await pool.query(
      `INSERT INTO room_members (room_id, user_id, role)
       VALUES ($1, $2, 'member')
       ON CONFLICT (room_id, user_id) DO NOTHING`,
      [roomId, userId]
    );

    // ★ 本当に入ったときだけ info (改善ループ 16 回目。再 join でも毎回出て、7 日 255 行のほぼ全部が入室していない回だった)
    if (inserted.rowCount && inserted.rowCount > 0) logger.info(`Bot joined room: ${req.user!.display_name} → ${roomId}`);
    else logger.debug(`Bot join (既にメンバー): ${req.user!.display_name} → ${roomId}`);

    // #390: 新規に入った時だけルームに出す。人間の招待と同じ見え方に揃える。
    // ★ rowCount で判定するのは必須。再 join でも出すと、常時再接続する bot
    //   (7 日で 208 回 join を叩いているものがある) の分でルームが埋まる。
    if (inserted.rowCount && inserted.rowCount > 0) {
      // ★ #486 入ったボット自身の接続を部屋に入れ、本人に知らせる
      announceRoomJoined(roomId, [userId]);
      await insertSystemMessage(roomId, `${req.user!.display_name}が参加しました`, getIo(), userId);
    }

    res.json({ success: true });
  } catch (err) {
    logger.error('Bot join error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/bot/rooms/:id/files?category=document&limit=30
 * ★ 12-20 LH 案 A (docs/18 §4.8、小野さん「作ってよいです」): 部屋の添付の一覧 (ギャラリーと同じく新しい順)。
 * 手元の AI がここで探し、中身は GET /api/bot/messages/:id/media?index=N で取って箱の /work に置く。
 * - 動画・音声は出さない (箱で扱わない・大きい)。category=document なら画像も外す
 * - index は 1 投稿の中の順番 (GET .../media と同じ並び created_at, id)
 * - 中身 (base64) と置き場の道 (file_path) は返さない
 * - 頼んだ人の印があれば、その人が入っている部屋だけ (scopeByRoom。外の AI の便では札のある部屋も断る)
 */
router.get('/rooms/:id/files', requireUuidId, scopeByRoom('param'), async (req, res) => {
  const roomId = String(req.params.id);
  if (!(await isRoomMember(roomId, req.user!.id))) return res.status(403).json({ error: E.ROOM_ACCESS_DENIED });
  const limit = parseLimit(req.query.limit as string | undefined, 30, 100);
  const docsOnly = req.query.category === 'document';
  try {
    const { rows } = await pool.query<{ message_id: string; index: number; file_name: string; mime_type: string; file_size: string; created_at: Date; sender_display_name: string }>(
      `SELECT x.message_id, x.idx AS index, x.file_name, x.mime_type, x.file_size, m.created_at, u.display_name AS sender_display_name
       FROM (
         SELECT mm.message_id, mm.file_name, mm.mime_type, mm.file_size,
                (ROW_NUMBER() OVER (PARTITION BY mm.message_id ORDER BY mm.created_at ASC, mm.id ASC) - 1)::int AS idx
         FROM message_media mm JOIN messages m2 ON m2.id = mm.message_id
         WHERE m2.room_id = $1
       ) x
       JOIN messages m ON m.id = x.message_id
       JOIN users u ON u.id = m.sender_id
       WHERE m.is_deleted = false
         AND x.mime_type NOT LIKE 'video/%' AND x.mime_type NOT LIKE 'audio/%'
         AND ($2::boolean = false OR x.mime_type NOT LIKE 'image/%')
       ORDER BY m.created_at DESC, x.message_id, x.idx
       LIMIT $3`,
      [roomId, docsOnly, limit + 1],
    );
    const hasMore = rows.length > limit;
    res.json({
      files: rows.slice(0, limit).map((r) => ({ ...r, file_size: parseInt(r.file_size) })),
      has_more: hasMore,
    });
  } catch (err) {
    logger.error('Bot room files error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * GET /api/bot/rooms/:id/membership?user_id=<X>
 * 指定 user が room のメンバーか返す (#282: 委譲の権限チェック用)。
 * least privilege: bot 自身がメンバーのルームのみ照会可 (= 非メンバールームは 403)。
 */
router.get('/rooms/:id/membership', requireUuidId, scopeByRoom('param'), async (req, res) => {
  const roomId = String(req.params.id);
  const botUserId = req.user!.id;
  const targetUserId = req.query.user_id as string | undefined;

  if (!targetUserId) {
    return res.status(400).json({ error: 'user_id は必須です' });
  }

  try {
    // bot 自身が当該ルームのメンバーか (least privilege)
    if (!(await isRoomMember(roomId, botUserId))) {
      return res.status(403).json({ error: E.ROOM_ACCESS_DENIED });
    }

    // 対象 user の在籍確認
    res.json({ is_member: await isRoomMember(roomId, targetUserId) });
  } catch (err) {
    logger.error('Bot membership check error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
