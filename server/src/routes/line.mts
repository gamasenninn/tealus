import { getIo } from '../io-registry.mts';
/**
 * LINE Bridge webhook endpoint (Phase 1、Inbound 受信のみ)
 *
 * POST /api/line/webhook/:secret
 *   - secret path verify (= 隠し URL)
 *   - X-Line-Signature HMAC-SHA256 verify
 *   - events[] iterate + dispatch (= text / image / audio)
 *   - LINE group → Tealus room mapping (= env LINE_GROUP_TO_ROOM、未登録 silent skip)
 *   - sender = LINE bot user (= env LINE_BOT_USER_ID)
 *   - ★ ★ ★ LINE 公式 spec 準拠: secret path/signature verify 失敗でも 200 silent return + log warn のみ
 *     (= 6/4 Day 19 fix、non-2xx で webhook auto-suspend 防止 + security 観点で URL/sig 情報 leak 防止)
 *   - ★ 200 OK 即返却 + background event dispatch (= LINE 公式 timeout 回避)
 *
 * @module routes/line
 */
import express from 'express';
import path from 'node:path';
import type { Server } from 'socket.io';
import { pool } from '../db/pool.mts';
import { runAsUser } from '../db/userContext.mts';
import { recordLineFailure } from '../services/lineFailedLog.mts';
import { verifyLineSignature } from '../services/lineSignature.mts';
import { fetchLineContent, fetchLineStickerImage, saveLineContentToFile } from '../services/lineBridge.mts';
import type { FetchLike } from '../services/lineBridge.mts';
import {
  postTextToTealus,
  postImageToTealus,
  postImagesToTealus,
  postVoiceToTealus,
  postFileToTealus,
  postVideoToTealus,
  postLocationToTealus,
} from '../services/lineMessageBridge.mts';
import type { LineSenderContext } from '../services/lineMessageBridge.mts';
import { ImageSetBuffer, DEFAULT_FLUSH_DELAY_MS, DEFAULT_MAX_WAIT_MS, imageSetContent } from '../services/lineImageSetBuffer.mts';
import { loadGroupToRoomMap } from '../services/lineGroupMappings.mts';
import { upsertGroupEntry, readGroupName } from '../services/lineGroupCatalog.mts';
import { getMemberDisplayName } from '../services/lineMemberCatalog.mts';
import { recordLineMessageLinks, findLinkedMessageId } from '../services/lineMessageLinks.mts';
import { logger } from '../utils/logger.mts';
import { applyContentLabel } from '../utils/lineContent.mts';
import { errorText } from '../utils/logFormat.mts';

export const router = express.Router();

/** LINE webhook event の source (= group message 時は groupId あり) */
interface LineEventSource {
  type?: string;
  groupId?: string;
  userId?: string | null;
}

/** LINE webhook event の message */
interface LineEventMessage {
  id: string;
  type?: string;
  text?: string;
  fileName?: string;
  stickerId?: string | number;
  title?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  /** ★ #353: 複数画像同時送信時のみ付与 (LINE 11.15 以前の Android は付かない) */
  imageSet?: { id: string; index: number; total: number };
  /** ★ #490: 引用返信のときだけ付く引用元の ID (文字とスタンプの便のみ)。引用元の本文は来ない */
  quotedMessageId?: string;
}

/** LINE webhook event */
interface LineWebhookEvent {
  type?: string;
  timestamp?: number;
  source?: LineEventSource;
  message?: LineEventMessage;
}

/** dispatchEvent の設定上書き (= test 用) */
interface DispatchConfig {
  groupToRoomMap?: Record<string, string>;
  botUserId?: string;
  channelToken?: string;
  mediaRoot?: string;
  skipCatalog?: boolean;
  sender?: LineSenderContext;
  senderLabel?: string | null;
  memberFetchImpl?: FetchLike;
}

/** dispatchEvent の options */
interface DispatchOptions {
  io?: Server | null;
  config?: DispatchConfig;
}

/** dispatchEvent の結果 (= skipped / posted のどちらか一方) */
interface DispatchResult {
  skipped?: string;
  posted?: string;
}

/**
 * 送信者ラベル「氏名@グループ名」を解決する (= #309 案A MVP)
 *
 * - cfg.senderLabel が明示指定されていればそれを使う (= test override、null も可)
 * - source.userId + channelToken が揃えば member profile (cache) で氏名を取得
 * - 氏名取得不可 (userId 無 / token 無 / API fail) は null → caller 側でラベルなし degrade
 * - group 名は catalog (= line-groups.json) から読む。未収集なら「氏名」のみ
 *
 * @returns 「氏名@グループ名」 or 「氏名」 or null
 */
async function resolveSenderLabel(
  event: LineWebhookEvent,
  groupId: string,
  channelToken: string | undefined,
  cfg: DispatchConfig = {}
): Promise<string | null> {
  if (Object.prototype.hasOwnProperty.call(cfg, 'senderLabel')) return cfg.senderLabel as string | null;

  const userId = event.source && event.source.userId;
  if (!userId || !channelToken) return null;

  let name: string | null = null;
  try {
    name = await getMemberDisplayName(groupId, userId, channelToken, { fetchImpl: cfg.memberFetchImpl });
  } catch (e) {
    logger.warn(`[LINE Bridge] sender name resolve failed: ${errorText(e)}`);
  }
  if (!name) return null;

  const groupName = readGroupName(groupId);
  return groupName ? `${name}@${groupName}` : name;
}

const SECRET_PATH = process.env.LINE_WEBHOOK_SECRET_PATH;
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET;
const CHANNEL_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const BOT_USER_ID = process.env.LINE_BOT_USER_ID;
const MEDIA_ROOT = process.env.MEDIA_ROOT || path.join(import.meta.dirname, '../../../media');

// ★ #353: imageSet 再構成バッファ (= プロセスに 1 個)。LINE の複数画像同時送信は
// 画像ごと別 webhook + 順不同で届くため、imageSet.id 単位で貯めて 1 メッセージに束ねる。
// total 未達でも、最後の 1 枚から LINE_IMAGESET_FLUSH_MS (既定 60s)・最初から LINE_IMAGESET_MAX_WAIT_MS (既定 5 分) で
// 部分 flush = 欠落しても止まらない。★ #552 以前は最初の 1 枚から 15s 固定で、遅い日はアルバムが割れた
const imageSetBuffer = new ImageSetBuffer({
  flushDelayMs: Number(process.env.LINE_IMAGESET_FLUSH_MS) || DEFAULT_FLUSH_DELAY_MS,
  maxWaitMs: Number(process.env.LINE_IMAGESET_MAX_WAIT_MS) || DEFAULT_MAX_WAIT_MS,
  onFlush: async (ctx, images, meta) => {
    // ★ 12-03 見直し A-3: 束の投稿が失敗したら、保存済みのファイルの道と部屋を残す (例外は今までどおりバッファの記録へ)
    const posted = await postImagesToTealus({
      roomId: ctx.roomId,
      sender: ctx.sender,
      mediaInfos: images.map((i) => i.mediaInfo),
      content: imageSetContent(ctx.content, images.length, meta),   // ★ #646 欠けたまま投稿するときは本文で知らせる
      io: ctx.io,
    }).catch((err) => {
      recordLineFailure('image-set', err, {
        roomId: ctx.roomId,
        content: imageSetContent(ctx.content, images.length, meta),
        images: images.map((i) => ({ relativePath: i.mediaInfo.relativePath, fileName: i.mediaInfo.fileName, mimeType: i.mediaInfo.mimeType, fileSize: i.mediaInfo.fileSize, lineMessageId: i.lineMessageId })),
      });
      throw err;
    });
    const { message } = posted;
    // ★ #490 束のどの 1 枚が引用されても同じ投稿へ引き当てる
    await linkPosted(images.map((i) => i.lineMessageId).filter((id): id is string => !!id), message?.id, ctx.roomId);
  },
});

/** ★ #490 引き当てられなかった引用返信に添える一文。黙って普通の投稿にすると、読む側 (人も AI も) が返信だと気づけない */
/**
 * 改善ループ 46: 停止のとき、貯まり中の束を投稿してから止める (app.mts の flushPending)。
 * ★ これが無いと、束は 1 枚も投稿されずに消える (LINE には 200 を返し済みで再送されない)
 */
export async function flushLineImageSets(): Promise<number> {
  return imageSetBuffer.flushAll();
}

export const QUOTE_NOT_FOUND_NOTE = '（LINE の引用返信。引用元はこちらに届いていません）';

/**
 * ★ #490 LINE から投稿した便の ID を記録する (引用返信の引き当て用)。
 * 失敗しても投稿は成立済みなので warn だけ (= 200 OK 最優先の作法)。
 */
async function linkPosted(lineMessageIds: string[], messageId: string | undefined, roomId: string): Promise<void> {
  if (!messageId || lineMessageIds.length === 0) return;
  try {
    await recordLineMessageLinks({ lineMessageIds, messageId, roomId });
  } catch (e) {
    logger.warn(`[LINE Bridge] link record failed: ${errorText(e)}`);
  }
}

/**
 * ★ #490 引用元の ID を同じ部屋の Tealus の投稿へ引き当てる。
 * @returns replyTo = 引き当てた投稿 / note = 引用返信なのに引き当てられなかった (記録前の投稿・別の部屋・DB の失敗)
 */
async function resolveQuote(message: LineEventMessage, roomId: string): Promise<{ replyTo?: string; note: boolean }> {
  if (!message.quotedMessageId) return { note: false };
  try {
    const found = await findLinkedMessageId(message.quotedMessageId, roomId);
    if (found) return { replyTo: found, note: false };
  } catch (e) {
    logger.warn(`[LINE Bridge] quote lookup failed: ${errorText(e)}`);
  }
  return { note: true };
}

/** 本文の末尾に一文を添える (本文が空なら一文だけ) */
function withNote(body: string, note: boolean): string;
function withNote(body: string | undefined, note: boolean): string | undefined;
function withNote(body: string | undefined, note: boolean): string | undefined {
  if (!note) return body;
  return body && body.length > 0 ? `${body}
${QUOTE_NOT_FOUND_NOTE}` : QUOTE_NOT_FOUND_NOTE;
}

/**
 * 単一 event を Tealus に post (= test-friendly な独立 function)
 *
 * ★ #673 RLS: LINE Bridge の口座 (LINE_BOT_USER_ID) を「今の利用者」にして流す。呼ぶのは署名を確かめたあとの webhook だけ。
 *   webhook は要求の中なのに利用者が無い (= 誰でもない) ので、包まないと DB が投稿を断る
 *   (2026-12-02 17:21 に本番で RLS を効かせてから 12-03 15 時台まで、LINE から来た便が 1 件も投稿できなかった)。
 *   画像の束はタイマーで後から投稿するが、タイマーはここで作られるので同じ利用者を引き継ぐ。
 *   柵は外さない: LINE Bridge が入っていない部屋には今までどおり書けない (人のいない仕事の口座 runAsSystem にはしない)
 *
 * @param event - LINE webhook event
 * @param options
 *   - options.io - Socket.IO instance
 *   - options.config - 設定上書き (= test 用)
 *     - groupToRoomMap, botUserId, channelToken, mediaRoot
 */
export function dispatchEvent(
  event: LineWebhookEvent | null | undefined,
  options: DispatchOptions = {}
): Promise<DispatchResult> {
  const botUserId = options.config?.botUserId || BOT_USER_ID;
  const run = botUserId ? runAsUser(botUserId, () => dispatchEventInner(event, options)) : dispatchEventInner(event, options);
  // ★ 12-03 見直し A-3: 失敗した便は LINE が再送しないので、event をファイルに残す (あとで流し直せる)。例外は今までどおり呼ぶ側へ
  return run.catch((err) => {
    recordLineFailure('event', err, { event });
    // ★ 改善ループ 167: 失敗した便は「見た」を外す (LINE が再送したら、もう一度受ける)
    if (event?.type === 'message' && typeof event?.message?.id === 'string') forgetLineSeen(event.message.id);
    throw err;
  });
}

const SEEN_TTL_MS = 30 * 60_000;
const seenLineMessages = new Map<string, number>();
/** この便の ID を 30 分以内に見たか (見ていなければ覚える)。改善ループ 166 */
function seenRecently(id: string, now = Date.now()): boolean {
  for (const [k, t] of seenLineMessages) { if (now - t < SEEN_TTL_MS) break; seenLineMessages.delete(k); }   // 古い順に並んでいる
  if (seenLineMessages.has(id)) return true;
  seenLineMessages.set(id, now);
  return false;
}
function forgetLineSeen(id: string): void { seenLineMessages.delete(id); }
/** テスト用 */
export function resetLineSeenForTest(): void { seenLineMessages.clear(); }

async function dispatchEventInner(
  event: LineWebhookEvent | null | undefined,
  options: DispatchOptions = {}
): Promise<DispatchResult> {
  const cfg = options.config || {};
  // ★ Phase 2.3: cfg.groupToRoomMap (= test 用 override) があればそれ、なければ file/env から webhook 毎 load
  // (= file 編集後 restart 不要、次 webhook で即反映)
  const map = cfg.groupToRoomMap || loadGroupToRoomMap();
  const botUserId = cfg.botUserId || BOT_USER_ID;
  // env 未設定時は undefined のまま下流へ流し、fetchLineContent 側の runtime check に委ねる (= JS 版と同挙動)
  const channelToken = (cfg.channelToken || CHANNEL_TOKEN) as string;
  const mediaRoot = cfg.mediaRoot || MEDIA_ROOT;
  const io = options.io;

  // entry log: silent skip ('not-group' 等) でも「届いた事実」を log で binary 残す
  // (= memory feedback_silent_skip_log_distinction.md、AI session が「届かない」誤判断するのを構造的に防止する device、恒久)
  // ★ #646 画像の組は id・何枚目/何枚 も書く (「9 枚になった」と言われたとき、LINE が 9 枚の組で送ったのか 1 枚落ちたのかを 1 行で分ける)
  const imgSet = event?.message?.imageSet;
  // ★ 改善ループ 166: LINE の再送で同じ便が 2 回来ると 2 回投稿していた (束では重複 1 枚で「揃った」になり 1 枚欠けた)。
  //   同じ便の ID はこのプロセスの中で 30 分覚えて捨てる
  const lineMsgId = event?.type === 'message' ? event?.message?.id : undefined;
  if (typeof lineMsgId === 'string' && lineMsgId && seenRecently(lineMsgId)) {
    logger.info(`[LINE Bridge] 同じ便がもう一度届いたので捨てます: ${lineMsgId.slice(-6)}`);
    return { skipped: 'duplicate' };
  }
  logger.info(`[LINE Bridge] dispatchEvent: type=${event?.type}, source=${event?.source?.type}, msg=${event?.message?.type}`
    + (imgSet?.id ? ` imageSet=${String(imgSet.id).slice(0, 8)} ${imgSet.index}/${imgSet.total}` : ''));

  // ★ #367: join (= bot がグループに招待された) は catalog upsert だけ通し、★ ★ 投影経路には入れない。
  // join は本文を持たないので Tealus に投稿するものが無い。目的は group ID / name を
  // 「1 通投稿してください」と頼む前に確定させ、mapping (= line-group-mappings.json) を先に書き終えられるようにすること
  // (= 2026-08-03「営業報告」追加時、join の 5 分後まで mapping が無く 3 件を unmapped-group で捨てた)。
  // memberJoined (= 他ユーザーの参加) は既に catalog にある group で起きるので対象外。
  if (event?.type === 'join' && event.source?.type === 'group' && event.source.groupId) {
    const joinGroupId = event.source.groupId;
    if (!cfg.skipCatalog) {
      // ★ message 経路と違い後続処理が無いので await できる (= webhook 応答は router 側で既に 200 済み)。
      // await して「catalog に入った / 名前が取れた」を log に binary で残す
      // (= memory feedback_silent_skip_log_distinction.md、入口 log だけでは upsert の成否が判別できない)
      await upsertGroupEntry(joinGroupId, {
        timestamp: event.timestamp ? new Date(event.timestamp).toISOString() : undefined,
      }, { accessToken: channelToken }).catch((e) => {
        // catalog 失敗は silent (= message 経路と同じ、200 OK 最優先)。name は次の message で再 try される
        logger.warn(`[LINE Bridge] catalog upsert failed (join): ${errorText(e)}`);
      });
      logger.info(`[LINE Bridge] join catalogued: ${joinGroupId} name=${readGroupName(joinGroupId) || '(未取得)'}`);
    }
    return { skipped: 'join-catalogued' };
  }

  if (!event || event.type !== 'message') return { skipped: 'not-message' };
  if (!event.source || event.source.type !== 'group') return { skipped: 'not-group' };

  // LINE spec 上 group source は groupId を必ず持つ (= 欠落時は下流の runtime check で JS 版同様に skip / warn)
  const groupId = event.source.groupId as string;

  // ★ Phase 2.3: catalog update (= group name 自動収集、unmapped/mapped 関係なく upsert)
  // user は server/config/line-groups.json で group name ↔ ID 対応を確認、★ ★ ID コピペで line-group-mappings.json 編集
  // catalog 失敗は silent (= dispatchEvent を阻害しない、200 OK 最優先)
  if (!cfg.skipCatalog) {
    const snippet = event.message?.text || (event.message?.type ? `[${event.message.type}]` : undefined);
    upsertGroupEntry(groupId, {
      sender: event.source.userId || undefined,
      snippet,
      timestamp: event.timestamp ? new Date(event.timestamp).toISOString() : undefined,
    }, { accessToken: channelToken }).catch((e) => {
      logger.warn(`[LINE Bridge] catalog upsert failed: ${errorText(e)}`);
    });
  }
  const roomId = map[groupId];
  if (!roomId) {
    logger.debug(`[LINE Bridge] unmapped group: ${groupId}`);
    return { skipped: 'unmapped-group' };
  }

  if (!botUserId) {
    logger.warn(`[LINE Bridge] LINE_BOT_USER_ID not set`);
    return { skipped: 'no-bot-user' };
  }

  const message = event.message;
  if (!message) return { skipped: 'no-message' };

  // ★ Option D (= Day 21 PM): bot user info を context object として取得 + 6 helper に sender 渡し
  // (= socket.user / req.user pattern 1:1 整合、helper 内 DB query ゼロ + module state ゼロ)
  // ★ ★ test override: cfg.sender で test 用に直接 sender object 渡せる
  let sender: LineSenderContext;
  if (cfg.sender) {
    sender = cfg.sender;
  } else {
    try {
      const userRes = await pool.query<LineSenderContext>(
        `SELECT id, display_name, avatar_url FROM users WHERE id = $1`,
        [botUserId]
      );
      if (userRes.rows.length === 0) {
        logger.warn(`[LINE Bridge] bot user not found: ${botUserId}`);
        return { skipped: 'bot-user-not-found' };
      }
      sender = userRes.rows[0];
    } catch (err) {
      logger.error(`[LINE Bridge] bot user fetch failed: ${errorText(err)}`);
      return { skipped: 'bot-user-fetch-error' };
    }
  }

  // ★ #309 案A: LINE 送信者名 + group 名を「**氏名@グループ名**」として content 先頭に添える (MVP)
  // 取得不可 (userId 無 / token 無 / API fail) は null → ラベルなしで従来どおり「LINE Bridge」表示に degrade
  const senderLabel = await resolveSenderLabel(event, groupId, channelToken, cfg);

  // ★ #490 引用返信: 引き当てたら reply_to に、引き当てられなければ本文に一文を添える
  const quote = await resolveQuote(message, roomId);
  const reply = quote.replyTo ? { replyTo: quote.replyTo } : {};

  switch (message.type) {
    case 'text': {
      const { message: posted } = await postTextToTealus({
        roomId,
        sender,
        content: applyContentLabel(senderLabel, withNote(message.text || '', quote.note)),
        ...reply,
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'text' };
    }

    case 'image': {
      const { buffer, mimeType } = await fetchLineContent(message.id, channelToken);
      const mediaInfo = await saveLineContentToFile(buffer, mimeType, mediaRoot, { subdir: 'line-images' });

      // ★ #353: 複数画像同時送信 (imageSet) はバッファに積み、そろってから 1 メッセージに束ねる。
      // imageSet 無し (単発 / LINE 11.15 以前の Android) は従来どおり個別 post に degrade。
      const imageSet = message.imageSet;
      if (imageSet && imageSet.id && imageSet.total > 1) {
        const flushed = imageSetBuffer.add(
          imageSet.id,
          imageSet.total,
          { index: imageSet.index, mediaInfo, lineMessageId: message.id },
          { roomId, sender, content: applyContentLabel(senderLabel, undefined), io }
        );
        return { posted: flushed ? 'image-set' : 'image-set-buffered' };
      }

      const { message: posted } = await postImageToTealus({
        roomId,
        sender,
        mediaInfo,
        content: applyContentLabel(senderLabel, undefined),
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'image' };
    }

    case 'audio': {
      const { buffer, mimeType } = await fetchLineContent(message.id, channelToken);
      const mediaInfo = await saveLineContentToFile(buffer, mimeType, mediaRoot, { subdir: 'line-voices' });
      const { message: posted } = await postVoiceToTealus({
        roomId,
        sender,
        mediaInfo,
        content: applyContentLabel(senderLabel, undefined),
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'voice' };
    }

    case 'file': {
      const { buffer, mimeType } = await fetchLineContent(message.id, channelToken);
      // ★ LINE webhook の file event は message.fileName を含む (= LINE Messaging API spec)
      // 元ファイル名で投影することで「.bin になってしまう」問題回避 (= 6/5 Day 20 user dogfood で判明)
      const mediaInfo = await saveLineContentToFile(buffer, mimeType, mediaRoot, {
        subdir: 'line-files',
        originalFileName: message.fileName,
      });
      const { message: posted } = await postFileToTealus({
        roomId,
        sender,
        mediaInfo,
        content: applyContentLabel(senderLabel, undefined),
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'file' };
    }

    case 'video': {
      const { buffer, mimeType } = await fetchLineContent(message.id, channelToken);
      const mediaInfo = await saveLineContentToFile(buffer, mimeType, mediaRoot, { subdir: 'line-videos' });
      const { message: posted } = await postVideoToTealus({
        roomId,
        sender,
        mediaInfo,
        content: applyContentLabel(senderLabel, undefined),
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'video' };
    }

    case 'sticker': {
      // ★ Phase 2.2: sticker は LINE 公式 sticker shop CDN から直接 PNG fetch
      // (= LINE Content API は sticker 非対応 = 400、★ 6/5 Day 20 dogfood で判明)
      // Tealus 既存 image type 流用で投影 (= migration 不要、image grid で自然表示)
      const { buffer, mimeType } = await fetchLineStickerImage(message.stickerId);
      const mediaInfo = await saveLineContentToFile(buffer, mimeType, mediaRoot, { subdir: 'line-stickers' });
      const { message: posted } = await postImageToTealus({
        roomId,
        sender,
        mediaInfo,
        content: applyContentLabel(senderLabel, withNote(undefined, quote.note)),
        ...reply,
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'sticker' };
    }

    case 'location': {
      // ★ Phase 2.2: location は text + markdown で投影 (= 既存 MessageBubble の markdown rendering で
      // 自動的に 「📍 + 緯度経度 + Google Maps link」 表示、messages schema 拡張なし)
      const { title, address, latitude, longitude } = message;
      const { message: posted } = await postLocationToTealus({
        roomId,
        sender,
        location: { title, address, latitude, longitude },
        senderLabel,
        io,
      });
      await linkPosted([message.id], posted?.id, roomId);
      return { posted: 'location' };
    }

    default:
      logger.debug(`[LINE Bridge] unsupported message type: ${message.type}`);
      return { skipped: `unsupported-type-${message.type}` };
  }
}

/**
 * POST /api/line/webhook/:secret
 *
 * raw body 受信 (= signature verify 必要、JSON.parse は verify 後)
 */
router.post(
  '/webhook/:secret',
  async (req, res) => {
    // (1) secret path check
    // LINE 公式 spec: webhook は常に 2xx 必須 (= non-2xx で webhook auto-suspend、6/4 Day 19 真犯人特定)
    // secret path mismatch でも 200 silent return + log warn のみ (= memory feedback_line_webhook_200_required.md)
    // security side benefit: 攻撃者に「URL exists」情報を leak しない
    if (!SECRET_PATH || req.params.secret !== SECRET_PATH) {
      logger.warn(`[LINE Bridge] secret path mismatch`);
      return res.status(200).json({ ok: true });
    }

    // (2) signature verify
    // LINE 公式 spec: webhook は常に 2xx 必須、signature verify failed でも 200 silent return + log warn のみ
    // security side benefit: 攻撃者に「signature verify status」情報を leak しない
    const signature = (req.headers['x-line-signature'] as string | undefined) || '';
    if (!verifyLineSignature(CHANNEL_SECRET, req.body, signature)) {
      logger.warn('[LINE Bridge] signature verify failed');
      return res.status(200).json({ ok: true });
    }

    // (3) parse body
    let payload: { events?: LineWebhookEvent[] };
    try {
      payload = JSON.parse(req.body.toString('utf8')) as { events?: LineWebhookEvent[] };
    } catch (e) {
      logger.warn(`[LINE Bridge] JSON parse failed: ${errorText(e)}`);
      return res.status(200).json({ ok: true }); // 200 で retry 防止
    }

    // (4) 200 OK 即返却 (= LINE 公式 timeout 回避、内部処理は async 続行)
    res.status(200).json({ ok: true });

    // (5) Background event dispatch
    // ★ 改善ループ 166: 入口の 1 行 (「LINE が送ってこなかった」と「届いたが events が空」を分ける。12-03 午前が判定できなかった)
    logger.info(`[LINE Bridge] webhook: events=${Array.isArray(payload.events) ? payload.events.length : 0}`);
    if (!Array.isArray(payload.events) || payload.events.length === 0) return;

    // io instance を lazy import (= app circular avoid、ESM でも dynamic import で遅延を保持)
    let io: Server | undefined;
    try {
      io = getIo();
    } catch {
      // ignore
    }

    for (const event of payload.events) {
      try {
        await dispatchEvent(event, { io });
      } catch (err) {
        logger.error(`[LINE Bridge] event dispatch error: ${errorText(err)}`);
      }
    }
  }
);

// Export dispatchEvent for unit testing (= named export、router へのプロパティ添付は #330 TS 化で廃止)
export { loadGroupToRoomMap }; // ★ re-export from lineGroupMappings for backward compat
