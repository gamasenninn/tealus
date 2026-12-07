/**
 * Codex SDK / CLI 認証エラー検出 helper (pre-α、#292 default 'v2' flip 前提)
 *
 * 6/5 サポート班観測 (= 藤井さん環境):
 *   [LightV2] stream error: Reconnecting... 5/5
 *   Failed to refresh token: Your session has ended
 *
 * これを ThreadErrorEvent.message / Error.message / proc.stderr 経由で detect、
 * user に「ChatGPT のサインインが切れました」案内を出すための pure function helper。
 *
 * light (= SDK in-process) + deep (= CLI spawn) の error 経路で共通使用、
 * SDK upgrade 時の追従点を 1 file に集約 (= 1 instrument 主義)。
 *
 * 注: 6/8 Day 23 dogfood で観測した
 *   [LightV2] post-turn stream error: Failed to parse item: ☐☐☐...
 * は Windows taskkill 出力混入の別 root cause、本 helper では false 返却 (= 既存 ignore 維持)。
 */

interface AuthFailPattern {
  kind: string;
  re: RegExp;
}

export const AUTH_FAIL_PATTERNS: AuthFailPattern[] = [
  // 6/5 観察 fixture (= 高信頼度)
  { kind: 'session_ended', re: /Your session has ended/i },
  { kind: 'refresh_failed', re: /Failed to refresh token/i },
  // SDK / CLI の error 文言として観察可能な候補 (= 中信頼度、conservative)
  { kind: 'unauthorized', re: /\b401\b|\bunauthorized\b/i },
  { kind: 'token_expired', re: /token[_ ]expired|invalid[_ ]token/i },
];

/**
 * ★★ 認証**ではない**と分かっている形 (#422)。★ 認証パターンより先に見る。
 *
 * 2026-09-06: codex が古くてモデル一覧を解釈できず落ちたのに「サインインが切れました」と
 * 案内し、★ 利用者にブラウザログインを繰り返させた。誤判定の理由は
 * **76KB のモデル一覧 JSON の中の `unauthorized` の 1 語**に中信頼度パターンが反応したこと。
 */
export const NON_AUTH_PATTERNS: AuthFailPattern[] = [
  // ★★★★ #431: **断定できる形を先に置く。**
  //   2026-09-11 の採用者環境では、この 400 本文の**あとに** codex_models_manager の行が出た。
  //   後ろの両義な行に先に当たると、**確実に言えることを曖昧な案内に落としてしまう**。
  { kind: 'model_not_supported', re: /not supported when using Codex with a ChatGPT account/i },
  // ★ 改善ループ 9 回目の H (2026-10-23): #606 で tealus の道具を required にしたので、道具が起動しないと
  //   codex はこの行で止まる。案内の表に無く、英語の生の文が部屋に出ていた
  // ★ 2026-12-07: モデル一覧の 2 つより先に見る。採用者#2 では道具が 60 秒で起動しきれずに落ちていて、
  //   モデル一覧の時間切れの行は一緒に出ていただけだった (12-06 はそちらを原因と読んだ)
  { kind: 'mcp_startup_failed', re: /required MCP servers failed to initialize/i },
  // ★ 2026-12-06 (サポート班から、採用者の環境): 回線が細いと、モデル一覧の取得は「時間切れ」で失敗する。
  //   その行にも codex_models_manager が付くので、下の両義な形より先に見る (でないと「codex を更新して」と案内し、
  //   更新しても直らない)。★ `Reconnecting...` の行では決めない (サインイン切れのときにも出る)
  { kind: 'models_refresh_timed_out', re: /failed to refresh available models:[^\n]{0,200}?(?:timed out|timeout)/i },
  // ★★★ #431: 名前を `cli_outdated` から変えた。**これは観測であって、原因ではない。**
  //   2026-09-06 は確かに CLI が古かったが、2026-09-11 は **CLI は新しく、モデルが使えなかった**。
  //   ★ 同じ行が 2 つの原因で出る以上、名前でも案内でも原因を断定しない。
  { kind: 'models_refresh_failed', re: /failed to decode models response|codex_models_manager/i },
];

/**
 * ★ 判定に使う範囲を絞る (#422)。
 *
 * ★★ **`body: {` から後ろは見ない。** サーバから返った JSON の中身であって、
 *   codex の言い分ではない。そこに出てくる語で原因を決めてはいけない。
 * ★ さらに先頭 2000 字までに限る (長大な stderr の末尾に紛れた 1 語で判定しない)。
 */
export function classifiableSlice(message: string): string {
  const bodyAt = message.search(/\bbody:\s*[{[]/i);
  const head = bodyAt >= 0 ? message.slice(0, bodyAt) : message;
  return head.slice(0, 2000);
}

export interface CodexAuthErrorResult {
  isAuth: boolean;
  kind: string | null;
  raw: string | undefined;
}

/**
 * error message を解析して認証切れ系か判定。
 *
 * @param message - ThreadErrorEvent.message / Error.message / stderr
 * @returns isAuth=true なら retry skip、user に再 login 案内推奨。
 *   複数 pattern hit 時は最初の hit を kind に返す (= deterministic)。
 */
export function detectCodexAuthError(message: string | undefined): CodexAuthErrorResult {
  if (!message || typeof message !== 'string') {
    return { isAuth: false, kind: null, raw: message };
  }
  const target = classifiableSlice(message);

  // ★★ 認証ではないと分かっている形を先に見る (#422)。順序が逆だと、
  //   モデル一覧の JSON に紛れた語で「認証切れ」と誤判定する。
  for (const { kind, re } of NON_AUTH_PATTERNS) {
    if (re.test(target)) {
      return { isAuth: false, kind, raw: message };
    }
  }
  for (const { kind, re } of AUTH_FAIL_PATTERNS) {
    if (re.test(target)) {
      return { isAuth: true, kind, raw: message };
    }
  }
  return { isAuth: false, kind: null, raw: message };
}

/**
 * ★ 判定の結果から、利用者に出す 1 行を作る (#422)。
 *
 * ★★ **分からないときは推測しない。** 間違った案内は、案内が無いより悪い ——
 *   2026-09-06 に「サインインが切れました」と出して、**利用者を無駄なログインに送り込んだ**。
 */
export function buildCodexErrorUserMessage(result: CodexAuthErrorResult): string {
  if (result.isAuth) return buildAuthFailUserMessage();
  if (result.kind === 'model_not_supported') {
    // ★ 断定してよい形。相手 (OpenAI) が「使えない」と名指ししている
    return 'そのモデルは ChatGPT アカウントの codex では使えません。'
      + 'サーバーの設定 (AGENT_LIGHT_MODEL / AGENT_DEEP_CODEX_MODEL) を確認してください。';
  }
  if (result.kind === 'models_refresh_timed_out') {
    // ★ 通信が遅いだけ。モデル名も codex の版も指さない (指すと、直らない作業に回す)
    return 'OpenAI との通信が時間内に終わりませんでした (モデル一覧の取得)。少し待ってから、もう一度送ってください。'
      + '続くときはサーバーの回線と、ログ (agent-server) を確認してください。';
  }
  if (result.kind === 'models_refresh_failed') {
    // ★★★ #431: 両義なので両方出す。★ 順番は「安い方から」——
    //   モデル名の確認は 1 分、codex の更新は数分 + 再起動。
    //   ★★ 2026-09-06 は codex が古く、2026-09-11 はモデルだった。**どちらも起きている。**
    return 'モデル一覧の取得に失敗しました。まず設定しているモデル名 '
      + '(AGENT_LIGHT_MODEL / AGENT_DEEP_CODEX_MODEL) を確認してください。'
      + '直らなければサーバーで codex を更新してください (`npm i -g @openai/codex@alpha`)。';
  }
  if (result.kind === 'mcp_startup_failed') {
    // ★ どの道具かは codex の文にある (`initialize: <名前>: …`)。名前だけ添える (理由の英文は出さない)
    const name = classifiableSlice(result.raw ?? '').match(/failed to initialize:\s*([A-Za-z0-9_.-]+)/i)?.[1];
    return `AI の道具${name ? ` (${name})` : ''}が起動しませんでした。少し待ってから、もう一度送ってください。`
      + '続くときは agent-server を再起動し、それでも直らなければサーバーのログ (agent-server) を確認してください。';
  }
  // ★ 原因が分からないときは、原因を名乗らずに調べ先を出す
  return 'AI の起動に失敗しました。サーバーのログ (agent-server) を確認してください。';
}

/**
 * モデル一覧の取得の失敗・時間切れは「一緒に出る行」で、ほかの原因で落ちたときにも出る (#431、2026-12-07)。
 * 断定できる原因 (認証切れ・使えないモデル・道具が起動しない) があれば、そちらを取る
 */
const ACCOMPANYING_KINDS = new Set(['models_refresh_failed', 'models_refresh_timed_out']);
const isDefinite = (r: CodexAuthErrorResult | null): boolean => !!r && (r.isAuth || (!!r.kind && !ACCOMPANYING_KINDS.has(r.kind)));

/**
 * 2 つの判定から、部屋に言う原因を選ぶ。断定できるほうが勝つ。同じ強さならあとから来たほう。
 * あとのほうが何も分からないなら、先のほうを残す
 */
export function strongerCause(prev: CodexAuthErrorResult | null, next: CodexAuthErrorResult | null): CodexAuthErrorResult | null {
  const known = (r: CodexAuthErrorResult | null): boolean => !!r && (r.isAuth || !!r.kind);
  if (!known(next)) return known(prev) ? prev : null;
  if (!known(prev)) return next;
  return isDefinite(prev) && !isDefinite(next) ? prev : next;
}

/**
 * ★★★ #431 原因が**分かったときだけ** 1 行を返す (分からなければ `null`)。
 *
 * ★ `buildCodexErrorUserMessage` は原因不明でも「ログを確認してください」を返すので、
 *   **生のエラー本文を出している呼び出し側がそれに差し替えると、情報が減る**。
 *   実際 2026-09-11 の 400 本文は、**そのまま読めば原因が分かる文**だった。
 * → ★★ 「分かったときは案内文、分からないときは呼び出し側の既存の出し方」を選べるようにする。
 */
export function buildKnownCauseUserMessage(result: CodexAuthErrorResult): string | null {
  if (!result.isAuth && !result.kind) return null;
  return buildCodexErrorUserMessage(result);
}

/**
 * user 向け日本語 1 行案内 (= raw 詳細は log only 推奨)。
 *
 * 文言設計 (= memory feedback_japanese_plain_language.md 適用):
 *   - 「subscription」「authentication」を日本語化 (= ChatGPT のサインイン)
 *   - 30 字以内 1 行、行動指示 (= codex login + 再起動) を明示
 */
export function buildAuthFailUserMessage(): string {
  return 'ChatGPT のサインインが切れました。サーバーで `codex login` を実行して再起動してください。';
}
