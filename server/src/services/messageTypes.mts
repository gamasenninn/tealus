/**
 * 口ごとに、投稿で名乗ってよい種類 (`type`) (2026-10-02、利用者判断)
 *
 * ★ 本番の使われ方 (2026-10-02 実測) に合わせた:
 *   - 画面からの投稿 (socket message:send) … 画面は type を送らない (既定の text)
 *   - REST の新規メッセージ … 画面のスタンプだけがこの口を使う。★ 2026-12-04 から stamp だけ (見直し B-7)。
 *     以前は text も通ったが、配信も通知も無く「DB にだけ入って誰にも届かない投稿」になった。文は socket か /api/bot/push で
 *   - ボットの投稿 (/api/bot/push) … フォームはボットだけが作る (60 日 214 件)
 * ★ system はどの口からも作れない。入退室・通話・スタンプの完成などはサーバの中の正規の口で作る。
 *   以前は名乗れば作れた (人の発言の吹き出しで「〜が通話を開始しました」を出せた)
 * ★ form は人の口から作れない。フォームへの返信は回答として扱われる (routes/prompts.mts) ため
 * ★ 狙いは人の悪意より、ボットの口を叩く AI が変な種類を混ぜる間違いを止めること
 * ★ 画像・音声・ファイル・動画は、それぞれのアップロードの口で作る (ここでは名乗れない)
 */
export const SOCKET_POST_TYPES: readonly string[] = ['text'];
export const REST_POST_TYPES: readonly string[] = ['stamp'];
export const REST_TEXT_REJECT_MESSAGE = 'この口で送れるのはスタンプだけです。文の投稿は画面から、外のプログラムからは /api/bot/push を使ってください';
export const BOT_POST_TYPES: readonly string[] = ['text', 'form'];

export function typeNotAllowedMessage(type: unknown, allowed: readonly string[]): string {
  return `type「${String(type).slice(0, 30)}」はこの口では使えません (使えるのは ${allowed.join(' / ')})`;
}

/**
 * 本文の長さの上限 (セキュリティチェックループの K、2026-10-27)。
 * ★ 以前は上限が無かった (JSON の受け取りの 100KB / socket の 1MB だけ)。本番の最長は人 20,248 字・機械 21,783 字 (10-27 実測) なので、
 *   その倍以上にして普段の貼り付けは止めない
 */
export const MAX_CONTENT_LENGTH = 50_000;
export const contentTooLongMessage = (len: number): string =>
  `本文が長すぎます (${len.toLocaleString()} 字。${MAX_CONTENT_LENGTH.toLocaleString()} 字まで)。分けて送ってください`;
