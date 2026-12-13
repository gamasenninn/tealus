/**
 * LINE Messaging API Content API client
 *
 * LINE webhook で受信した message の binary content (= 画像 / 音声 / video / file)
 * を message ID 経由で fetch + 一時 file 保存。
 *
 * 関連:
 *   - LINE 公式 docs: https://developers.line.biz/en/reference/messaging-api/#get-content
 *   - LINE Bridge Phase 1 (= 本日 Day 17、Inbound 受信)
 *
 * @module services/lineBridge
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeExt } from '../utils/safeExt.mts';

/**
 * ★ 改善ループ 166: LINE への取得の時間切れ。以前は無く、LINE が返さないと Node の既定 (約 5 分) まで待ち、
 *   1 つの webhook の中の後ろの便が全部遅れた (待っている間に再起動すると、その便は消える)
 */
// ★ 改善ループ 167: 中身を受け取り終わるまでの時間なので、大きな動画でも切らないよう長めにとる (60 秒では足りない恐れ)
export const LINE_FETCH_TIMEOUT_MS = 5 * 60_000;

export const LINE_CONTENT_API_BASE = 'https://api-data.line.me/v2/bot/message';
export const LINE_STICKER_CDN_BASE = 'https://stickershop.line-scdn.net/stickershop/v1/sticker';

/** test 用 fetch mock を差し込める fetch 型 (= default global fetch) */
export type FetchLike = typeof globalThis.fetch;

/** fetchLineContent / fetchLineStickerImage の return value */
export interface LineContentResult {
  buffer: Buffer;
  mimeType: string;
}

/** saveLineContentToFile の return value */
export interface SavedLineContent {
  filePath: string;
  relativePath: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
}

/**
 * MIME type → file extension の最小 mapping
 * (= LINE が返す典型的 MIME のみ、不明 type は 'bin')
 */
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/m4a': '.m4a',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/x-m4a': '.m4a',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
};

export function extensionForMime(mimeType: string | null | undefined): string {
  if (!mimeType) return '.bin';
  const lower = mimeType.split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[lower] || '.bin';
}

/**
 * LINE Content API から binary を fetch
 *
 * @param messageId - LINE webhook event の message.id
 * @param accessToken - LINE channel access token
 * @param options.fetchImpl - test 用 fetch mock (= default global fetch)
 * @throws Error - response not ok, network error 等
 */
export async function fetchLineContent(
  messageId: string,
  accessToken: string,
  options: { fetchImpl?: FetchLike; retryDelaysMs?: number[] } = {}
): Promise<LineContentResult> {
  if (!messageId) throw new Error('messageId is required');
  if (!accessToken) throw new Error('accessToken is required');

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!fetchImpl) throw new Error('fetch implementation not available');

  const url = `${LINE_CONTENT_API_BASE}/${encodeURIComponent(messageId)}/content`;
  // ★ #530 LINE は動画などの変換が終わっていないと 202 (中身は空) を返す。2xx なので以前は成功として
  //   0 バイトを保存し、LINE の動画の 24% (57 本) が再生できないまま残った。間を空けて取り直す
  //   (webhook への返事は先に済ませているので、待っても LINE を待たせない)
  const delays = options.retryDelaysMs ?? LINE_CONTENT_RETRY_DELAYS_MS;
  let response = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(LINE_FETCH_TIMEOUT_MS) });
  for (let i = 0; response.status === 202 && i < delays.length; i++) {
    await new Promise((r) => setTimeout(r, delays[i]));
    response = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(LINE_FETCH_TIMEOUT_MS) });
  }

  if (!response.ok) {
    throw new Error(`LINE Content API responded ${response.status} ${response.statusText}`);
  }
  if (response.status === 202) {
    throw new Error(`LINE Content API responded 202 (変換が終わらない、${delays.length} 回取り直した)`);
  }

  const mimeType = response.headers.get('content-type') || 'application/octet-stream';
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  // ★ #530 中身が空なら保存しない (再生できないファイルが残るより、失敗としてログに残す方がよい)
  if (buffer.length === 0) throw new Error('LINE Content API の中身が空でした (0 バイト)');

  return { buffer, mimeType };
}

/** ★ #530 202 (準備中) のときの取り直しの間隔。合計 約 1 分 */
export const LINE_CONTENT_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

/**
 * LINE content buffer を local file に保存
 *
 * @param buffer - fetchLineContent 結果の buffer
 * @param mimeType - fetchLineContent 結果の mimeType
 * @param baseDir - 保存先 directory (= 既存 media/ 配下推奨)
 * @param options.subdir - subdirectory (= e.g. 'line-images', 'line-voices')
 * @param options.originalFileName - user が LINE で送った元ファイル名 (= type=file 時の webhook message.fileName)
 *   - 指定時: display 名 (= 返却 fileName) は原名、physical 拡張子は原名拡張子優先 → MIME 推測の順
 *   - 未指定時: display 名 = physical 名 = `${timestamp}-${random}${MIME 拡張子}`
 */
export async function saveLineContentToFile(
  buffer: Buffer,
  mimeType: string,
  baseDir: string,
  options: { subdir?: string; originalFileName?: string } = {}
): Promise<SavedLineContent> {
  if (!Buffer.isBuffer(buffer)) throw new Error('buffer must be Buffer');
  if (!baseDir) throw new Error('baseDir is required');

  const subdir = options.subdir || 'line';
  const dir = path.join(baseDir, subdir);
  await fs.mkdir(dir, { recursive: true });

  // 拡張子: originalFileName 優先 (= MIME type 不明な file に強い)、なければ MIME 推測
  const originalExt = safeExt(options.originalFileName);   // ★ #561 英数字だけ
  const ext = originalExt || extensionForMime(mimeType);

  const random = crypto.randomBytes(12).toString('hex');
  const physicalFileName = `${Date.now()}-${random}${ext}`;

  // display 名: originalFileName あれば原名 (= file system 危険文字 sanitize)、なければ physical 名
  const displayFileName = options.originalFileName
    ? options.originalFileName.replace(/[\/\\:*?"<>|]/g, '_')
    : physicalFileName;

  const filePath = path.join(dir, physicalFileName);
  const relativePath = path.join(subdir, physicalFileName).replace(/\\/g, '/');

  await fs.writeFile(filePath, buffer);

  return {
    filePath,
    relativePath,
    fileName: displayFileName,
    fileSize: buffer.length,
    mimeType,
  };
}

/**
 * LINE 公式 sticker shop CDN から sticker image を fetch
 *
 * LINE Content API (= fetchLineContent) は ★ ★ sticker 非対応 (= 400 Bad Request)、
 * sticker は ★ ★ ★ 公式 sticker shop CDN から直接 fetch する別仕様 (= LINE Messaging API doc)。
 * webhook event の stickerId を URL に組み立てて PNG 取得。
 *
 * @param stickerId - LINE webhook event の message.stickerId
 * @param options.fetchImpl - test 用 fetch mock (= default global fetch)
 * @throws Error - response not ok 等
 */
export async function fetchLineStickerImage(
  stickerId: string | number | null | undefined,
  options: { fetchImpl?: FetchLike } = {}
): Promise<LineContentResult> {
  if (stickerId === null || stickerId === undefined || stickerId === '') {
    throw new Error('stickerId is required');
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!fetchImpl) throw new Error('fetch implementation not available');

  const url = `${LINE_STICKER_CDN_BASE}/${encodeURIComponent(stickerId)}/android/sticker.png`;
  const response = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(LINE_FETCH_TIMEOUT_MS) });

  if (!response.ok) {
    throw new Error(`LINE Sticker CDN responded ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  return { buffer, mimeType: 'image/png' };
}
