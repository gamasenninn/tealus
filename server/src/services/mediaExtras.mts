/**
 * 添付 1 つぶんの「寸法とサムネイル」(message_media の width / height / thumbnail_path)。
 *
 * ★ リファクタリングループ 3 (11-30): 人のアップロード (routes/media)・機械の push-image / push-file (routes/bot)・
 *   LINE の画像 2 か所 (lineMessageBridge) の 4 か所に写しがあり、片方だけ直した日が 2 回あった (#548・改善ループ 40)。
 *   ここ 1 か所で作る。作れなくても投稿は止めない (null)。
 * ★ thumbnail.mts とは別のファイルにしている: LINE のテストは thumbnail.mts を丸ごと差し替えるので、同じファイルに置くと
 *   この関数ごと消える
 */
import sharp from 'sharp';
import { generateThumbnail } from './thumbnail.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

export interface MediaExtras { width: number | null; height: number | null; thumbnailPath: string | null }

/**
 * @param opts.isImage 種類の名乗りに頼らず画像として扱う (LINE の画像の投稿。種類は相手の返す content-type で、
 *   application/octet-stream のことがある)
 * @param opts.tag ログの頭 (どこの添付か)
 */
export async function mediaExtras(filePath: string, mimetype: string, opts: { isImage?: boolean; tag?: string } = {}): Promise<MediaExtras> {
  const tag = opts.tag ?? '[media]';
  const isImage = opts.isImage === true || mimetype.startsWith('image/');
  let width: number | null = null;
  let height: number | null = null;
  if (isImage) {
    try {
      const metadata = await sharp(filePath).metadata();
      width = metadata.width || null;
      height = metadata.height || null;
    } catch (e) {
      logger.warn(`${tag} 画像の寸法を読めません (寸法なしで続けます): ${errorText(e)}`);
    }
  }
  let thumbnailPath: string | null = null;
  try {
    thumbnailPath = await generateThumbnail(filePath, isImage && !mimetype.startsWith('image/') ? 'image/unknown' : mimetype);
  } catch (e) {
    logger.warn(`${tag} サムネイルを作れません (なしで続けます): ${errorText(e)}`);
  }
  return { width, height, thumbnailPath };
}
