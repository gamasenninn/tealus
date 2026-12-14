import { createLogger, format, transports } from 'winston';
import 'winston-daily-rotate-file';
import path from 'node:path';

export const logger = createLogger({
  level: 'debug',
  format: format.combine(
    format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    format.printf(({ timestamp, level, message }) => {
      return `${timestamp} [${level}] ${message}`;
    })
  ),
  transports: [
    new transports.Console({
      format: format.combine(
        format.colorize(),
        format.printf(({ timestamp, level, message }) => {
          return `${timestamp} [${level}] ${message}`;
        })
      ),
    }),
    new transports.DailyRotateFile({
      dirname: path.join(import.meta.dirname, 'logs'),
      filename: 'rtc-server-%DATE%.log',
      datePattern: 'YYYY-MM-DD',
      maxFiles: '14d',
    }),
  ],
});

/**
 * 記録を書き終えてから終わる (2026-12-14)。
 * ★ ファイルへの書き込みは後から行われるので、logger.error のすぐ後に process.exit すると最後の行が消えた。
 *   12-14 に 2 回、古い rtc-server が口 3100 を持ったまま新しい方が起動に失敗したが、記録には
 *   「使用中です」の行が残っておらず、何が起きたか分からなかった
 * ★ 書き終わらなくても timeoutMs で終わる (終われない方が困る)
 */
export function exitAfterFlush(
  log: { once: (ev: 'finish', fn: () => void) => unknown; end: () => unknown },
  code: number,
  exit: (code: number) => void = (c) => process.exit(c),
  timeoutMs = 2000,
): void {
  let done = false;
  const finish = () => { if (!done) { done = true; exit(code); } };
  log.once('finish', finish);
  setTimeout(finish, timeoutMs).unref?.();
  log.end();
}
