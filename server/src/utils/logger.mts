import { createLogger, format, transports } from 'winston';
import 'winston-daily-rotate-file';
import path from 'node:path';
import { formatLine } from './logFormat.mts';

/**
 * ★ ミリ秒まで出す (#359 B-1)。agent-server 側と揃える —— 揃っていないと
 *   proxy の切断行と `subscriber removed` の Δ が、片方の丸めのぶんだけ嘘になる。
 *   (agent-server/src/lib/logger.mts の LOG_TIMESTAMP_FORMAT と同じ値。
 *    別パッケージなので import せず、両方に同じテストを置いている)
 */
export const LOG_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH:mm:ss.SSS';

export const logger = createLogger({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  format: format.combine(
    format.timestamp({ format: LOG_TIMESTAMP_FORMAT }),
    format.errors({ stack: true }),
    format.printf(formatLine)
  ),
  transports: [
    new transports.Console({
      format: format.combine(
        format.colorize(),
        format.printf(formatLine)
      ),
    }),
    new transports.DailyRotateFile({
      // ★ 12-03: 別プロセスで起こす使い捨ての本体 (e2e など) が本番の記録に混ざらないよう、置き場を変えられる。既定は今までどおり server/logs
      dirname: process.env.TEALUS_LOG_DIR || path.join(import.meta.dirname, '../../logs'),
      filename: 'tealus-server-%DATE%.log',
      datePattern: 'YYYY-MM-DD',
      maxFiles: '14d',
    }),
  ],
});
