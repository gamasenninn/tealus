/**
 * HEIC の写真は受け取るときに JPEG に変える (2026-12-03 小野さん「B案ですすめよう。負荷が無視できないならそのとき再検討」)
 *
 * ★ 写真の部品 (sharp) は HEIC を読めず (読めるのは AVIF だけ)、今までは .heic をそのまま置いて配っていた。
 *   描けるのは新しい Safari (17 以降) だけで、Chrome・Android・古い Safari では「?」になった。人には形式は関係ない。
 *   iPhone から直接送るとブラウザが JPEG に変えるが、iCloud 経由で Mac から選ぶと HEIC のまま来る (採用者#2、12-03)
 * ★ 読むのは heic-decode (中身は libheif-js、LGPL-3.0。WebAssembly で動き、ネイティブの部品は要らない)。書くのは sharp。
 * ★ 重さ: 1 枚ずつ順に変える (重ねない)。元の .heic は残さず、JPEG だけを残す。
 *   iPhone の 1 枚 (3024×4032) で 約 0.8 秒・一時的に 約 280MB (12-03 実測)。
 *   JPEG は画素から書き直すので、写真の付帯情報 (位置情報など) は付かない
 * ★ 変えられなければ HeicConvertError。元のファイルも消し、呼ぶ側が「JPEG・PNG で送ってください」と断る (壊れた「?」の投稿を作らない)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import decode from 'heic-decode';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

export class HeicConvertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HeicConvertError';
  }
}

export const HEIC_REJECT_MESSAGE = 'HEIC の写真を変換できませんでした。JPEG・PNG にして送ってください';

const HEIC_TYPES = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);

export function isHeic(mimetype: string, filename: string): boolean {
  return HEIC_TYPES.has(mimetype.toLowerCase()) || /\.(heic|heif)$/i.test(filename);
}

export interface UploadedFileLike {
  path: string;
  filename: string;
  originalname: string;
  mimetype: string;
  size: number;
}

const toJpgName = (name: string) => name.replace(/\.(heic|heif)$/i, '') + '.jpg';

// 1 枚ずつ順に (重さを重ねない)
let chain: Promise<unknown> = Promise.resolve();

/** outDir: JPEG を置くフォルダ (既定は元と同じ)。種類の札なしで届いた .heic は files/ に置かれるので、呼ぶ側が images/ を渡す */
export function convertHeicUpload<T extends UploadedFileLike>(file: T, outDir?: string): Promise<T> {
  const run = chain.then(() => convertOne(file, outDir ?? path.dirname(file.path)));
  chain = run.catch(() => undefined);
  return run;
}

async function convertOne<T extends UploadedFileLike>(file: T, outDir: string): Promise<T> {
  const started = Date.now();
  const outPath = path.join(outDir, toJpgName(file.filename));
  try {
    const { width, height, data } = await decode({ buffer: await fs.readFile(file.path) });
    await sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 } })
      .jpeg({ quality: 90 })   // ★ 小さく圧縮する方式 (mozjpeg) は 1 枚 1.5 秒・得は 1MB ほどなので使わない (12-03 実測、heicToJpegReal.test)
      .toFile(outPath);
    const { size } = await fs.stat(outPath);
    await fs.rm(file.path, { force: true });
    logger.info(`[heic] JPEG に変えました ${file.filename} → ${path.basename(outPath)} ${width}x${height} ${file.size}→${size} bytes ${Date.now() - started}ms`);
    return { ...file, path: outPath, filename: path.basename(outPath), originalname: toJpgName(file.originalname), mimetype: 'image/jpeg', size };
  } catch (err) {
    await fs.rm(file.path, { force: true }).catch(() => undefined);
    await fs.rm(outPath, { force: true }).catch(() => undefined);
    logger.warn(`[heic] JPEG に変えられませんでした ${file.filename}: ${errorText(err)}`);
    throw new HeicConvertError(HEIC_REJECT_MESSAGE);
  }
}
