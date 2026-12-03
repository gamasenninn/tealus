/**
 * LINE の便が投稿で失敗したら、あとで流し直せるようにファイルに 1 行残す (2026-12-03 見直し A-3)
 *
 * ★ LINE には先に 200 を返す (返さないと LINE が webhook を止める) ので、LINE は再送しない。
 *   12-03 は RLS で断られ、記録 1 行だけで便が消えた (写真は保存済みだったので手で投稿し直した)。
 * ★ 置き場: LINE_FAILED_DIR (既定 ~/.tealus/line-failed/)。日ごとのファイルに JSON を 1 行ずつ。
 *   中身: 文などは LINE の event そのまま (本文・LINE の利用者 ID を含む。社外には出さない)、写真の束は保存済みのファイルの道と部屋。
 *   鍵 (チャネルのトークン) は入れない
 * ★ 書けなくても投稿の処理は止めない (記録に warn だけ)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

export function lineFailedDir(): string {
  return process.env.LINE_FAILED_DIR || path.join(os.homedir(), '.tealus', 'line-failed');
}

export function recordLineFailure(kind: 'event' | 'image-set', err: unknown, data: Record<string, unknown>): void {
  try {
    const dir = lineFailedDir();
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const day = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);   // JST の日付
    const line = JSON.stringify({ at: now.toISOString(), kind, error: errorText(err), ...data });
    fs.appendFileSync(path.join(dir, `${day}.jsonl`), line + '\n');
    logger.warn(`[LINE Bridge] 投稿できなかった便を ${path.join(dir, `${day}.jsonl`)} に残しました (kind=${kind})`);
  } catch (e) {
    logger.warn(`[LINE Bridge] 投稿できなかった便を残せませんでした: ${errorText(e)}`);
  }
}
