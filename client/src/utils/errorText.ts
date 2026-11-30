/**
 * 失敗の理由を画面の文にする (リファクタリングループ 9、11-30)。
 *
 * ★ 同じ仕事が 4 通りに写されていた: `: String(err)` (Error でないと "[object Object]")・`: '原因不明'`・
 *   `: ''` (転送は「転送に失敗しました: 」と末尾がコロンで切れた)・notifyFailure の「理由が無ければ付けない」。
 *   理由はサーバが日本語で返す (api 層が Error に包む)。
 * ★ 約 80 か所の `String(err)` は今回は置き換えていない (食い違っていた所だけ。次に触るときにこれを使う)
 */

/** 理由の文。Error の空でない message → 文字の throw はそのまま → それ以外は fallback */
export function errorText(err: unknown, fallback = '原因不明'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

/** 「〜に失敗しました: 理由」。理由が取れなければ「: 」ごと付けない */
export function withReason(prefix: string, err: unknown): string {
  const reason = errorText(err, '');
  return reason ? `${prefix}: ${reason}` : prefix;
}
