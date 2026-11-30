/**
 * 長い返事を部屋へ分けて出すときの切り方 (改善ループ 144)。
 * ★ 以前は light / lightV2 / deep / deepCodex に同じ 4 行が写してあり、maxLength 字で機械的に切っていた。
 *   文の途中・表の行の途中で切れた投稿が出ていた (11-02・11-03 の LINEブリッジ、4,000 字 + 334 字)
 * ★ 上限の手前の後ろ半分に改行があれば、その直後で切る (改行は前の塊に残す)。無ければ従来どおり上限で切る
 * ★ つなぎ直すと元の文と 1 文字も違わない (落とさない・足さない)。ただし空白だけの塊は出さない (改善ループ 145。
 *   本体の /bot/push は空白だけの本文を 400 で断り、前の塊を出したあとにエラー文が続いていた)
 */
export function splitMessage(text: string, maxLength: number): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    const nl = remaining.lastIndexOf('\n', maxLength - 1);
    const cut = nl >= Math.floor(maxLength / 2) ? nl + 1 : maxLength;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks.filter((c) => c.trim().length > 0);
}
