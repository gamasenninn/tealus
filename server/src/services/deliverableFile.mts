/**
 * アシスタントが部屋に渡せるファイルの種類 (2026-12-05 小野さん判断、改善ループ 150 の守りの見直し)。
 *
 * ★ アシスタント (agent-server) は 12-04 から、作ったファイルを部屋に添付できる (tealus の道具 send_file)。
 *   添付できる場所は作業場所の中に囲ってあるが、種類は何でも通っていた。渡すのは成果物 (表・文書・画像・文字のファイル) なので、
 *   その種類だけに限る。実行ファイル・書庫・データベースのファイルなどは渡さない。
 * ★ 効かせるのは「人に頼まれたアシスタントの投稿」だけ (依頼した人の印 X-Tealus-Requester が付いた /api/bot/push-file)。
 *   ほかの機械 (CC ブリッジ・LINE・EC の中継など) の添付は今までどおり。
 * ★ 見るのは名前の末尾 (拡張子)。中身までは見ない — ここは「うっかり・資料の中の指示に乗せられて」を減らす手前の絞りで、
 *   守りの本体は作業場所の囲い (tealus-mcp の lib/fileGuard) と、送り先を依頼した人の部屋に絞る中継 (#564)。
 */
const DELIVERABLE = new Set([
  // 表・文書・発表
  'xlsx', 'xls', 'csv', 'tsv', 'pdf', 'docx', 'pptx',
  // 画像
  'png', 'jpg', 'jpeg', 'gif', 'webp',
  // 文字のファイル (send_text_as_file: 要約・レポート・コード)
  'txt', 'md', 'json', 'html', 'htm', 'xml', 'yaml', 'yml', 'log', 'py', 'js', 'ts', 'sql',
]);

/** 名前の末尾の拡張子 (小文字)。無ければ空 */
export function extensionOf(fileName: string): string {
  const base = String(fileName ?? '').trim().split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** アシスタントが渡してよい種類か */
export function isDeliverableName(fileName: string): boolean {
  return DELIVERABLE.has(extensionOf(fileName));
}

/** 断るときの文 */
export function notDeliverableMessage(fileName: string): string {
  const ext = extensionOf(fileName);
  return `アシスタントが部屋に渡せるのは、表・文書・画像・文字のファイルだけです (${ext ? `.${ext}` : '拡張子なし'} は渡せません)`;
}
