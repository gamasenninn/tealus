import express from 'express';
import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { requireMember } from '../middleware/roomAccess.mts';
import fs from 'node:fs';
import { upload, getMessageType, getSubdir, decodeFileName, findOversizedFile, sizeLimitMessage, discardUploadOnFailure, MEDIA_ROOT } from '../middleware/upload.mts';
import { isHeic, convertHeicUpload, HeicConvertError } from '../services/heicToJpeg.mts';
import path from 'node:path';
import { mediaExtras } from '../services/mediaExtras.mts';
import { MAX_UPLOAD_FILES } from '../constants/config.mts';
import { attachMedia, attachForwards } from '../services/messageAttachments.mts';
import type { AttachableMessage } from '../services/messageAttachments.mts';
import { announcePost } from '../services/postEffects.mts';
import { isUuid, badIdMessage } from '../utils/uuid.mts';
import { webhookMessage } from '../services/webhookMessage.mts';
import type { MediaRow, MessageRow } from '../types.mts';
import { parseLimit, parseOffset } from '../utils/queryLimit.mts';
import { isRoomMember } from '../services/roomMembership.mts';

export const router = express.Router({ mergeParams: true });

/** messages 行 (= docs/02_DB設計.md) */

/**
 * POST /api/rooms/:id/media
 * Upload one or more files and create a media message
 * Supports: upload.single('file') or upload.array('files', 20)
 */
router.post('/', authenticate, requireMember, (req, res, next) => {
  upload.array('files', MAX_UPLOAD_FILES)(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        // ★ 種類ごとの上限は受け取りながら数えて、超えた時点でここに来る (2026-10-30 判断 M、limitedDiskStorage)
        return res.status(413).json({ error: sizeLimitMessage(err) ?? 'ファイルサイズが上限を超えています（画像 10MB・動画 1GB・その他 100MB）' });
      }
      return res.status(400).json({ error: err.message });
    }
    // ★ #497 種類ごとの上限。1 つでも超えたら全部を断り、保存済みのファイルは消す (一緒に送った小さいファイルも)
    const received = (req.files as Express.Multer.File[] | undefined) || (req.file ? [req.file] : []);
    const over = findOversizedFile(received);
    if (over) {
      await Promise.all(received.map((f) => fs.promises.unlink(f.path).catch(() => {})));
      return res.status(413).json({ error: `${over.name} のサイズが上限（${over.limitMb}MB）を超えています` });
    }
    next();
  });
}, discardUploadOnFailure, async (req, res) => {   // ★ リファクタリングループ 41: 断った・失敗したとき (応答が 400 以上) は受け取ったファイルを消す。try の外の失敗 (返信先の確かめ・pool.connect) でも残さない
  const roomId = req.params.id;
  const userId = req.user!.id;

  // Support both single file (field: 'file') and multiple files (field: 'files')
  const files = (req.files as Express.Multer.File[] | undefined) || (req.file ? [req.file] : []);
  if (files.length === 0) {
    return res.status(400).json({ error: 'ファイルが添付されていません' });
  }

  // ★ 12-03: HEIC は JPEG に変えてから扱う (services/heicToJpeg)。DB の接続を握る前に変える (1 枚 1〜数秒かかる)。
  //   変えられなければ断る (受け取ったファイルは discardUploadOnFailure が消す)。req.files の中身も差し替えるので、消すときも新しい道を見る
  for (const file of files) {
    if (!isHeic(file.mimetype, file.originalname)) continue;
    try {
      Object.assign(file, await convertHeicUpload(file, path.join(MEDIA_ROOT, getSubdir('image/jpeg'))));
    } catch (err) {
      if (err instanceof HeicConvertError) return res.status(415).json({ error: err.message });
      throw err;
    }
  }

  // Determine message type from first file
  const messageType = getMessageType(files[0].mimetype);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Create one message for all files
    const msgResult = await client.query<MessageRow>(
      `INSERT INTO messages (room_id, sender_id, type)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [roomId, userId, messageType]
    );
    const message = msgResult.rows[0];

    const mediaRecords: MediaRow[] = [];

    for (const file of files) {
      const subdir = getSubdir(file.mimetype);
      const relativePath = `${subdir}/${file.filename}`;

      // 寸法とサムネイル (4 か所の写しを services/mediaExtras に。リファクタリングループ 3)
      const { width, height, thumbnailPath } = await mediaExtras(file.path, file.mimetype, { tag: '[media upload]' });

      const mediaResult = await client.query<MediaRow>(
        `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, width, height, thumbnail_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [message.id, relativePath, decodeFileName(file.originalname), file.mimetype, file.size, width, height, thumbnailPath]
      );
      mediaRecords.push(mediaResult.rows[0]);
    }

    await client.query('COMMIT');
    res.locals.uploadSaved = true;   // ★ ループ 41: ここから先で失敗しても、保存済みのファイルを消させない (discardUploadOnFailure)

    // Broadcast via Socket.IO
    const fullMessage = {
      ...message,
      sender_display_name: req.user!.display_name,
      sender_avatar_url: req.user!.avatar_url,
      media: mediaRecords,
    };
    // ★ 2026-09-27 (#383): 人が上げた写真・動画・ファイルにも通知を鳴らす (テキストと転送には元から鳴っていた)。
    // ★ 2026-09-28 (#463): 機械 (is_bot) の分は、ルームの管理者が「機械の投稿も鳴らす」を選んだルームだけ鳴らす
    const typeLabel = messageType === 'image' ? '📷 写真' : messageType === 'video' ? '🎬 動画' : '📎 ファイル';
    const mediaBody = files.length > 1 ? `${typeLabel} (${files.length} 件)` : typeLabel;
    // ★ 付随処理は announcePost から (docs/07 §5.1、#3)。★ 投稿はもう済んでいるので、ここで失敗しても 201 を返す
    //   (リファクタリングループ 11: 以前は try の中で 500 を返し、画面が送り直して二重の便になりえた。機械の口・音声便と揃えた)
    await announcePost({
      roomId: roomId as string,
      emit: fullMessage,
      push: req.user!.is_bot
        ? { kind: 'machine', post: { roomId: roomId as string, senderId: userId, senderName: req.user!.display_name, messageId: message.id, body: mediaBody } }
        : { kind: 'human', senderId: userId, payload: { title: req.user!.display_name, body: mediaBody, data: { roomId, messageId: message.id } } },
      webhook: { kind: 'off', reason: '意図 (docs/07 §3.1 #3)。アップロードは本文を持たず、写真を上げただけで AI が反応するのを避ける' },
      preview: { kind: 'off', reason: '不明 (docs/07 §3.2)。本文が無いので付ける対象も無い' },
    }).catch((err: unknown) => logger.error('Media upload: 付随処理に失敗 (投稿は済み):', err));

    res.status(201).json({
      message,
      media: mediaRecords,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Media upload error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  } finally {
    client.release();
  }
});

/**
 * GET /api/rooms/:id/media/gallery
 * Media gallery — list all media in a room with optional tag filter
 */
router.get('/gallery', authenticate, requireMember, async (req, res) => {
  const roomId = req.params.id;
  const { tag, category, offset = 0, limit = 30 } = req.query as {
    tag?: string;
    category?: string;
    offset?: string | number;
    limit?: string | number;
  };
  const limitNum = parseLimit(limit, 30, 100);
  const offsetNum = parseOffset(offset);

  // Category to mime_type prefix mapping
  const categoryMap: Record<string, string | null> = {
    image: 'image/%',
    video: 'video/%',
    audio: 'audio/%',
    document: null, // special handling below
  };

  try {
    const conditions = ['m.room_id = $1', 'm.is_deleted = false'];
    const params: unknown[] = [roomId];
    let paramIdx = 2;

    if (tag) {
      // ID の形でない値は 400 (改善ループ 156。以前は DB が断って 500 になった)
      if (typeof tag !== 'string' || !isUuid(tag)) return res.status(400).json({ error: badIdMessage(String(tag)) });
      conditions.push(`mt.tag_id = $${paramIdx++}`);
      params.push(tag);
    }

    if (category && category in categoryMap) {
      if (category === 'document') {
        conditions.push(`mm.mime_type NOT LIKE 'image/%' AND mm.mime_type NOT LIKE 'video/%' AND mm.mime_type NOT LIKE 'audio/%'`);
      } else {
        conditions.push(`mm.mime_type LIKE $${paramIdx++}`);
        params.push(categoryMap[category]);
      }
    }

    const tagJoin = tag ? 'JOIN message_tags mt ON mt.message_id = m.id' : '';
    const whereClause = conditions.join(' AND ');

    // ★ #701: 並びは最後まで決まる形にする (同じ時刻の投稿・1 つの投稿に添付が複数あると、ページの境で重なる・抜けるのを防ぐ)。
    //   投稿の中の並びは GET .../media と同じ (created_at, id)
    const query = `
      SELECT mm.*, m.sender_id, m.type AS message_type, m.created_at AS message_created_at,
             u.display_name AS sender_display_name
      FROM message_media mm
      JOIN messages m ON m.id = mm.message_id
      JOIN users u ON u.id = m.sender_id
      ${tagJoin}
      WHERE ${whereClause}
      ORDER BY m.created_at DESC, m.id DESC, mm.created_at ASC, mm.id ASC
      LIMIT $${paramIdx++} OFFSET $${paramIdx++}
    `;
    params.push(limitNum + 1, offsetNum);

    const result = await pool.query<MediaRow & { sender_id: string; message_created_at: Date; sender_display_name: string }>(query, params);
    const hasMore = result.rows.length > limitNum;
    const media = hasMore ? result.rows.slice(0, limitNum) : result.rows;

    res.json({ media, has_more: hasMore });
  } catch (err) {
    logger.error('Media gallery error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/rooms/:id/media/forward
 * 既存 message (image / video / file) を別 room へリンク方式で転送
 * (= file_path 共有、binary 重複なし、DB schema 変更なし)
 *
 * body: { source_message_id: UUID }
 * response 201: { message: { ...full message with media + forwarded_from_message... } }
 *
 * 設計:
 * - 元 message の type は image / video / file 限定 (= text は socket 経路、voice / stamp は後 phase)
 * - 元 room の member check 必須 (= 自分が見れた message しか転送できない invariant)
 * - message_media は INSERT-FROM-SELECT で全 row 複製、file_path 共有 (= disk binary 1 つ)
 */
const FORWARDABLE_MEDIA_TYPES = ['image', 'video', 'file'];
router.post('/forward', authenticate, requireMember, async (req, res) => {
  const targetRoomId = (req.params as { id: string }).id;
  const userId = req.user!.id;
  const { source_message_id } = req.body as { source_message_id?: string };

  if (!source_message_id) {
    return res.status(400).json({ error: 'source_message_id は必須です' });
  }
  if (!isUuid(source_message_id)) return res.status(400).json({ error: badIdMessage(source_message_id) });   // ★ #543

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const srcResult = await client.query<Pick<MessageRow, 'id' | 'room_id' | 'type' | 'content' | 'is_deleted'>>(
      'SELECT id, room_id, type, content, is_deleted FROM messages WHERE id = $1',
      [source_message_id]
    );
    if (srcResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '元メッセージが見つかりません' });
    }
    const src = srcResult.rows[0];
    if (src.is_deleted) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '削除済みメッセージは転送できません' });
    }
    if (!FORWARDABLE_MEDIA_TYPES.includes(src.type)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'このメッセージ種別は転送できません' });
    }

    if (!(await isRoomMember(src.room_id, userId, client))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'メッセージへのアクセス権限がありません' });
    }

    const insertMsg = await client.query<MessageRow>(
      `INSERT INTO messages (room_id, sender_id, type, content, forwarded_from)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [targetRoomId, userId, src.type, src.content, source_message_id]
    );
    const newMessage = insertMsg.rows[0];

    await client.query(
      `INSERT INTO message_media (message_id, file_path, file_name, mime_type, file_size, width, height, thumbnail_path)
       SELECT $1, file_path, file_name, mime_type, file_size, width, height, thumbnail_path
       FROM message_media WHERE message_id = $2`,
      [newMessage.id, source_message_id]
    );

    await client.query('COMMIT');

    const fullMessage: AttachableMessage = {
      ...newMessage,
      sender_display_name: req.user!.display_name,
      sender_avatar_url: req.user!.avatar_url,
    };
    // ★ ここから先は投稿が済んだあと。失敗しても 201 を返す (リファクタリングループ 11、上のアップロードと同じ)。
    //   添付の付け足しに失敗しても、部屋への配信・通知はする (別々に拾う。fable の見直し)
    try {
      await attachMedia([fullMessage]);
      await attachForwards([fullMessage]);
    } catch (err) {
      logger.error('Media forward: 添付の付け足しに失敗 (投稿は済み):', err);
      fullMessage.media ??= [];
    }
    try {

    // ★ 付随処理は announcePost から (docs/07 §5.1、#4)
    const typeLabel = src.type === 'image' ? '画像' : src.type === 'video' ? '動画' : 'ファイル';
    await announcePost({
      roomId: targetRoomId,
      emit: fullMessage,
      push: { kind: 'human', senderId: userId, payload: {
        title: req.user!.display_name,
        body: `📎 ${typeLabel}を転送`,
        data: { roomId: targetRoomId, messageId: fullMessage.id },
      } },
      webhook: { kind: 'on', payload: {
        room: { id: targetRoomId },
        // ★ 改善ループ 66: 添付のファイル名・作った時刻も載せる (以前は無く、AI から見てファイル名が「不明なファイル」だった)
        message: webhookMessage({ message: { ...fullMessage, type: src.type, content: fullMessage.content ?? null }, sender: req.user!, forwardedFrom: source_message_id }),
      } },
      preview: { kind: 'off', reason: '不明 (docs/07 §3.2)。プレビューが付くのは #1 と #13 だけ' },
    });
    } catch (err) {
      logger.error('Media forward: 付随処理に失敗 (投稿は済み):', err);
    }

    res.status(201).json({ message: fullMessage });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    logger.error('Media forward error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  } finally {
    client.release();
  }
});
