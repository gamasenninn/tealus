/**
 * Agent Server 設定
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { logger } from './lib/logger.mts';
import { resolveCodexBin } from './lib/codexBin.mts';
import { DEFAULT_AGENT_LIGHT_MODEL, DEFAULT_AGENT_ROUTER_MODEL, DEFAULT_AGENT_DEEP_CODEX_MODEL } from './lib/modelDefaults.mts';

// ★ テスト中 (Jest の中) は本番の .env を読まない (構造的なレビュー 2-3、2026-12-02。本体の #468 と同じ形)。
//   以前は無条件に読み、外部 API の鍵・本番の DB の口座など 36 項目がテストから見えていた。
//   jest.setup.js が DB などを先に決めて逃げていたのは、この読み込みがあったため
if (!process.env.JEST_WORKER_ID) {
  dotenv.config();
}

// TTS Provider — 'browser' | 'aivis-cloud' | 'openai' | 'gemini' | 'none'
// unset 時は AIVIS_API_KEY の有無で自動判定（既存ユーザー保護）。
// 解決結果をモジュール load 時にログ出力 — OSS 採用者のトラブルシュート用。
//
// ★★★★ #444: 'openai' は **自動判定に入れない。**
//   OPENAI_API_KEY は agent 機能 (Light / Router / 会話モード) で常時設定済みなので、
//   ★ 有無で自動切替すると **全採用者の声が黙って変わる**。
//   ★★ 'openai' を使うには TTS_PROVIDER の明示が要る。
//   ★★★ 'gemini' (2026-09-26) も同じ理由で自動判定に入れない (GOOGLE_API_KEY は Gemini 系の実験で設定済み)。
export const TTS_PROVIDER = process.env.TTS_PROVIDER
  || (process.env.AIVIS_API_KEY ? 'aivis-cloud' : 'browser');

logger.info(
  `TTS provider: ${TTS_PROVIDER} `
  + `(AIVIS_API_KEY: ${process.env.AIVIS_API_KEY ? `set, ${process.env.AIVIS_API_KEY.length} chars` : 'unset'}, `
  + `TTS_PROVIDER env: ${process.env.TTS_PROVIDER || 'unset'})`
);

// Deep agent (Claude Code CLI) availability — Claude MAX 契約者向けの premium 機能。
// 起動時に 1 回だけ検出し、不在なら Router が Light に silent fallback する。
// テスト用に AGENT_DEEP_AVAILABLE_OVERRIDE=true|false で強制 override 可能。
function detectClaudeCli(): boolean {
  if (process.env.AGENT_DEEP_AVAILABLE_OVERRIDE === 'true') return true;
  if (process.env.AGENT_DEEP_AVAILABLE_OVERRIDE === 'false') return false;
  try {
    const cmd = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    const result = spawnSync(cmd, ['--version'], {
      stdio: 'ignore',
      shell: process.platform === 'win32',
      timeout: 5000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

export const DEEP_AVAILABLE = detectClaudeCli();

logger.info(
  `Deep agent: ${DEEP_AVAILABLE
    ? 'enabled (claude CLI found)'
    : 'disabled (claude CLI not found — Light のみで動作)'}`
);

// Codex CLI availability — #276 Deep Codex 用の Claude MAX 代替候補。
// 起動時に 1 回だけ検出し、不在なら Router が「Codex CLI + ChatGPT subscription 必要」
// message を返す。テスト用に AGENT_DEEP_CODEX_AVAILABLE_OVERRIDE=true|false で強制 override 可能。
/**
 * ★ #423 起動する codex の場所。`AGENT_CODEX_BIN` で明示できる。
 *
 * ★★ 指定しないと PATH 任せになるが、**agent-server は `npm start` で起動するので
 *   PATH の先頭に `node_modules/.bin` が入る**。`@openai/codex-sdk` がローカルの codex を
 *   連れてくるため、**グローバルを更新しても そちらは使われない** (2026-09-06 に踏んだ)。
 */
export const CODEX_BIN = resolveCodexBin();

/** ★ 実際に起動する codex の版。分からなければ null (検出できないこと自体を出す) */
function detectCodexVersion(): string | null {
  try {
    const result = spawnSync(CODEX_BIN, ['--version'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 5000,
    });
    if (result.status !== 0) return null;
    return (result.stdout || '').trim() || null;
  } catch {
    return null;
  }
}

function detectCodexCli(): boolean {
  if (process.env.AGENT_DEEP_CODEX_AVAILABLE_OVERRIDE === 'true') return true;
  if (process.env.AGENT_DEEP_CODEX_AVAILABLE_OVERRIDE === 'false') return false;
  return CODEX_VERSION !== null;
}

export const CODEX_VERSION = detectCodexVersion();
export const DEEP_CODEX_AVAILABLE = detectCodexCli();

// ★★ どれを起動するかを必ず出す (#423)。手元の `codex --version` は「手元の PATH の答え」で
//   あって、agent が起動するものとは限らない。**取り違えたまま何時間も探すのを防ぐ。**
logger.info(
  `Deep Codex agent: ${DEEP_CODEX_AVAILABLE
    ? `enabled — bin=${CODEX_BIN} version=${CODEX_VERSION}`
    : `disabled (codex CLI not found — bin=${CODEX_BIN}。DEEP_AGENT_PROVIDER=codex 時は要 install)`}`
);

// Server
export const PORT = parseInt(process.env.AGENT_PORT || '4000');

// Tealus API
export const TEALUS_API_URL = process.env.TEALUS_API_URL || 'http://localhost:3000';
export const TEALUS_BOT_ID = process.env.TEALUS_BOT_ID;
export const TEALUS_BOT_PASS = process.env.TEALUS_BOT_PASS;

// LH (ローカルハーネス) の CLI に頼んだ人の鍵を出す口 (docs/18 §8 の 10、routes/lhRequesterKey.mts)。
// ★ 合言葉が 16 字未満 (未設定を含む) なら口ごと無い。出すのは試験の口座 (利用者の ID をカンマで) だけ
export const LH_CLI_SECRET = process.env.LH_CLI_SECRET || '';
export const LH_TEST_USER_IDS = (process.env.LH_TEST_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);

// OpenAI
export const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
/** ★ TTS_PROVIDER=gemini の鍵 (2026-09-26)。★★ 有料プランであること (無料枠は送った文が製品改善に使われる) */
export const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

// #405 Realtime 音声会話のモデル (docs/08 §12)。
// ★ 既定は mini。成立の基準① (2 秒) が mini で落ちたら flagship (gpt-realtime-2.1) で測り直す、
//   が R0 の分岐なので env で差し替えられるようにしてある。料金は約 4 倍違う。
export const REALTIME_MODEL = process.env.REALTIME_MODEL || 'gpt-realtime-2.1-mini';
// ★ Light / Router の既定はわざと API key 経路の既定 (mini)。LIGHTV2_AUTH=subscription では使えないので AGENT_LIGHT_MODEL を設定する (2027-01-01)
export const AGENT_LIGHT_MODEL = process.env.AGENT_LIGHT_MODEL || DEFAULT_AGENT_LIGHT_MODEL;
export const AGENT_ROUTER_MODEL = process.env.AGENT_ROUTER_MODEL || DEFAULT_AGENT_ROUTER_MODEL;

// Light v2 auth path (#258):
// - undefined / 'api-key' (default): OPENAI_API_KEY を渡す (production 向き)
// - 'subscription': apiKey 渡さず ~/.codex/auth.json (codex login 済) で auth
//   ChatGPT Plus/Pro/Team 持ちで dogfood / dev 用、API cost 0、Fast Mode access 可
export const LIGHTV2_AUTH = process.env.LIGHTV2_AUTH;

// Deep Agent Provider (#276): 'claude' (default) | 'codex'
// - 'claude': claude -p 経由 (= Claude MAX 契約必須、既存挙動維持)
// - 'codex':  codex exec 経由 (= ChatGPT subscription or API key)
export const DEEP_AGENT_PROVIDER = process.env.DEEP_AGENT_PROVIDER || 'claude';

// Deep Codex auth (#276): 'subscription' (default) | 'api-key'
// - 'subscription': OPENAI_API_KEY を渡さず ~/.codex/auth.json で auth (★ 安全 default、API cost 0)
// - 'api-key':      OPENAI_API_KEY を渡す (★ 課金注意、Deep mode は 12-50k tokens × call)
export const DEEP_CODEX_AUTH = process.env.DEEP_CODEX_AUTH || 'subscription';

// Deep Codex model (#276): codex exec の -m 引数
//
// ★★★ 既定を gpt-5.4 → gpt-5.5 に上げた (2026-09-11)。★ 採用者環境 (v0.9) で Deep Codex が
//   全面停止し、真因がこの既定値だった (サポート班の報告 2026-09-10、採用者#2 が自力で特定)。
//   gpt-5.4 は ChatGPT アカウントでは使えず、codex がモデル一覧のデコードに失敗して stream が切れる。
// ★★ 表示は `auth failed (unauthorized)` になるため **再ログインへ誤誘導する** (#422 は v0.9 に未収録)。
// ★ 実測 (2026-09-10): gpt-5.4 ✗ / gpt-5.4-mini ✗ / gpt-5.5-mini ✗ / gpt-5.6 ✗ / gpt-5.5 ○ / gpt-5.6-luna ○
//   → ★★ mini は系統ごと不可。★★★ 「新しければ良い」でもない (名前ごとに違う)。
// ★ 設定の取り違えは起動時に warn する (utils/codexModelGuard.mts)。**止めはしない**。
// ★★★★ 2026-10-15: gpt-5.5 は 10-14 19:00 UTC に ChatGPT アカウントの Codex から外された → gpt-5.6-sol
//   (gpt-5.6-sol も OpenAI の案内の gpt-6.1-sol も codex 0.128 では不可。codex-sdk 0.162.1 でどちらも通る)
//   ★ 2026-12-15 codex-sdk 0.177.4 に上げ、本家の Deep は .env で gpt-6.3-astra (0.162.1 では不可)。ライトは gpt-5.6-sol のまま
// ★★★★ 2027-01-01: gpt-5.6-sol も ChatGPT アカウントの Codex から外された (gpt-6 も不可) → gpt-6.2-sol (codex 0.177.4 で実測)
export const AGENT_DEEP_CODEX_MODEL = process.env.AGENT_DEEP_CODEX_MODEL || DEFAULT_AGENT_DEEP_CODEX_MODEL;

// Tavily
export const TAVILY_API_KEY = process.env.TAVILY_API_KEY;

// Workspace
// #292 follow-up (= 藤井さん環境 Deep Codex bug fix、6/8 Day 23):
// codex CLI は CODEX_HOME に絶対 path 要求、claude -p は相対容認。
// path.resolve normalize で全 consumer (Deep / Light v2 / sessionManager) に絶対 path 伝播。
export const WORKSPACE_ROOT = path.resolve(process.env.AGENT_WORKSPACE_ROOT || './agent-workspaces');

// Light tier backend selector (#292、6/8 Day 23 mechanism + 6/9 Day 24 default flip):
//   'v1':                    @openai/agents SDK (= API key mode 友好、サブスクなし user 向け)
//   'v2' (default、6/9〜):   codex-sdk (= ChatGPT subscription 反映、サブスク user voice 反映)
//   /abs/path/to/file.js:    自作 backend (processLight export 義務)
// 不正値 / file 不在は既定の 'v2' に落とす (= 起動止めない、log に error)。名前は大文字・前後の空白を無視して読む (12-22)
export const AGENT_LIGHT_BACKEND = process.env.AGENT_LIGHT_BACKEND || 'v2';

// Webhook
export const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';

// MCP Cache
export const MCP_CACHE_TTL = parseInt(process.env.MCP_CACHE_TTL || String(30 * 60 * 1000));  // 30分
export const MCP_SWEEP_INTERVAL = parseInt(process.env.MCP_SWEEP_INTERVAL || String(5 * 60 * 1000));  // 5分

// Limits
// #314: 画像生成 + ギャラリー保存や、organon prompt 込みの重い Deep タスクは 5 分で切れる
// ことがあったため 8 分へ引き上げ（6/21 アイコン生成インシデント）。env で上書き可。
export const DEEP_TIMEOUT = parseInt(process.env.DEEP_TIMEOUT || '480000');  // 8分
// #270: ルーム処理キューの外側タイムアウト。Light v1/v2 path が SDK 内部でハングして
// Promise が永久 pending になっても、この時間でキューを強制 unblock する最終防衛線。
// DEEP_TIMEOUT(8分) + Deep safety net(10秒) より長く取り、正常な Deep 処理は切らない。
export const QUEUE_TASK_TIMEOUT = parseInt(process.env.QUEUE_TASK_TIMEOUT || '540000');  // 9分
export const DEEP_MAX_BUFFER = parseInt(process.env.DEEP_MAX_BUFFER || '10485760');  // 10MB
// LIGHT_CONTEXT_MESSAGES: #230 で削除 (TealusSession 不要、agent が自分で get_messages を呼ぶ)
// LIGHT_MAX_TURNS: D4 哲学下で multi-step tool chain (get_messages → get_message_media → 応答) が必要、
// default 12 (4 step × 3 retry 余地)。8 では PDF 解析で exceed した実績 (#229/#230 follow-up)。
// settings.json の max_turns で UI override 可、env でも override 可
export const LIGHT_MAX_TURNS = parseInt(process.env.LIGHT_MAX_TURNS || '12');
