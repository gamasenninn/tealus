/**
 * Deep Codex Agent — `codex exec` spawn (#276)
 *
 * 現 Deep agent (= `claude -p` spawn、deep.mts) の Codex CLI 版 mirror。
 * env DEEP_AGENT_PROVIDER=codex で dispatcher が本 file の processDeepCodex を呼ぶ。
 *
 * 設計判断:
 * - CLI spawn pattern: codex CLI も Claude `-p` 同型の stdin/stdout pipe (= codex exec - --json)
 * - MCP config: ~/.codex/config.toml 直接編集を避け、CODEX_HOME を room 別に切替 (★ #419 で workspace の外へ移した)
 * - auth: subscription path (= ~/.codex/auth.json) を copy で継承、API key fallback は env で明示 opt-in
 * - approval / sandbox: --dangerously-bypass-approvals-and-sandbox + --sandbox danger-full-access
 *
 * 関連: Issue #276 (= [spike] codex exec / app server の deep capability 検証)
 *       Light v2 (#258、lightV2.mts) で確立済の Codex SDK auth pattern を CLI mode で再現
 */
import { splitMessage } from '../lib/splitMessage.mts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { logger } from '../lib/logger.mts';
import { promptForLog } from '../lib/promptText.mts';
import { sentToOwnRoom, ownRoomSentText, finalAlreadyDelivered, isDeliveryToolCall } from '../lib/ownRoomSend.mts';
import * as botApi from '../lib/botApi.mts';
import * as deepRegistry from './deepRegistry.mts';
import * as config from '../config.mts';
import { buildLightV2McpConfig } from './lightV2.mts';
import { detectCodexAuthError, buildCodexErrorUserMessage } from '../lib/codexAuthError.mts';
import { agentChildEnv } from '../lib/childEnv.mts';
import { readRoomConfig } from '../lib/roomConfigPaths.mts';
import { codexHomePath } from '../lib/codexRollout.mts';
import { postLeftoverImages, isImagePostToolCall } from '../lib/leftoverImages.mts';
import { errorText } from '../lib/logFormat.mts';

/** MCP server 定義 (deep.mts の createDeepMcpConfig 同 form) */
export interface McpServerDef {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** codex が付くまで待つ (付かなければその回を失敗にする)。tealus だけに付ける (lightV2.mts) */
  required?: boolean;
  /** 起動を待つ秒数 (codex の既定は 10)。required と組で使う */
  startup_timeout_sec?: number;
}
export type McpServersConfig = Record<string, McpServerDef>;

/** cancel / registry 連携用に ChildProcess へ付与する独自プロパティ */
export type TealusChildProcess = ChildProcess & {
  _tealusCancelled?: boolean;
  _tealusWorkspacePath?: string;
  _tealusSafetyNetFired?: boolean;
  _tealusTimer?: NodeJS.Timeout;
};

/** codex exec --json の JSONL event (消費するフィールドのみ) */
interface CodexJsonlEvent {
  __parseError?: boolean;
  raw?: string;
  type?: string;
  text?: string;
  item?: {
    type?: string;
    text?: string;
    tool?: string;
    status?: string;
    result?: { content?: Array<{ type?: string; text?: string }> };
  };
}

export function getDefaultCodexHome(): string {
  return path.join(os.homedir(), '.codex');
}

/**
 * TOML 文字列 escape (= basic string、" 内で使う想定の subset)
 * backslash → \\、double quote → \"
 */
export function tomlEscape(s: unknown): string {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * mcp_servers object を TOML format に serialize
 *
 * 入力 = deep.mts の createDeepMcpConfig 同 form:
 *   {
 *     tealus: { command: 'npx', args: [...], env: { TEALUS_API_URL: '...' } },
 *   }
 *
 * 出力 (= codex CLI が認識する [mcp_servers.X] section form):
 *   [mcp_servers.tealus]
 *   command = "npx"
 *   args = ["-y", "github:..."]
 *
 *   [mcp_servers.tealus.env]
 *   TEALUS_API_URL = "..."
 */
export function serializeMcpServersToToml(mcp_servers: McpServersConfig): string {
  const lines: string[] = [];
  for (const [name, def] of Object.entries(mcp_servers)) {
    lines.push(`[mcp_servers.${name}]`);
    if (def.command) {
      lines.push(`command = "${tomlEscape(def.command)}"`);
    }
    if (Array.isArray(def.args)) {
      const argsToml = def.args.map((a) => `"${tomlEscape(a)}"`).join(', ');
      lines.push(`args = [${argsToml}]`);
    }
    if (def.required === true) {
      lines.push('required = true');
    }
    if (typeof def.startup_timeout_sec === 'number' && Number.isFinite(def.startup_timeout_sec)) {
      lines.push(`startup_timeout_sec = ${def.startup_timeout_sec}`);
    }
    lines.push('');
    if (def.env && typeof def.env === 'object' && Object.keys(def.env).length > 0) {
      lines.push(`[mcp_servers.${name}.env]`);
      for (const [k, v] of Object.entries(def.env)) {
        lines.push(`${k} = "${tomlEscape(v)}"`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

// ★ #419 CODEX_HOME の置き場 (`<WORKSPACE_ROOT>/_codex-homes/<agentId>/<roomId>`) は lib/codexRollout.mts に 1 つ
//   (2026-10-27、Light v2 の会話の記録も同じ置き場へ移すため)
export { codexHomePath };

/**
 * CODEX_HOME を準備する:
 * - ~/.codex/auth.json を copy (= subscription auth path 継承)
 * - config.toml 動的生成 (= mcp_servers 定義)
 *
 * spawn 時 env CODEX_HOME=<返り値> で切替する。
 *
 * ★★ #419 **書き出し先は workspace の外**。ここには **ChatGPT の OAuth トークン (auth.json)** と
 *   **OPENAI_API_KEY / GOOGLE_API_KEY / TEALUS_PASSWORD (config.toml)** が入る。
 *   workspace は filesystem MCP の root なので、置くと `read_file` で**そのまま読める**
 *   (2026-09-06 実測: 14 ルームすべてに両方)。
 *
 * ★★★ `.deep_mcp_config.json` (211abea) と**同じ形がもう 1 つあった**。1 つ直して満足し、
 *   同じ形をもう一度探さなかったのが取りこぼしの理由。
 *   → **「コードが workspace の中に書く」ものは全部同じ扱いにする。**
 *
 * ★ codex が作る `sessions/rollout-*.jsonl` (中身に鍵が写り込む) も CODEX_HOME の下なので、
 *   置き場を移すと同時に外へ出る。
 *
 * options.codexHomeSrc: auth.json の copy 元 dir (= default ~/.codex)、test で fake home 用
 */
export function prepareCodexHome(
  workspacePath: string,
  mcp_servers: McpServersConfig | null | undefined,
  options: { codexHomeSrc?: string } = {}
): string {
  // ★ #419 workspace の外へ。<WORKSPACE_ROOT>/_codex-homes/<agentId>/<roomId>
  const homePath = codexHomePath(workspacePath);
  fs.mkdirSync(homePath, { recursive: true });

  // auth.json copy (subscription auth path 継承)
  const codexHomeSrc = options.codexHomeSrc || getDefaultCodexHome();
  const srcAuthPath = path.join(codexHomeSrc, 'auth.json');
  const destAuthPath = path.join(homePath, 'auth.json');
  if (fs.existsSync(srcAuthPath)) {
    fs.copyFileSync(srcAuthPath, destAuthPath);
    logger.debug(`[deepCodex] auth.json copied: ${srcAuthPath} -> ${destAuthPath}`);
  } else {
    logger.warn(`[deepCodex] ~/.codex/auth.json not found, subscription auth will fail. Run \`codex login\` first.`);
  }

  // config.toml 動的生成
  const tomlContent = serializeMcpServersToToml(mcp_servers || {});
  const configTomlPath = path.join(homePath, 'config.toml');
  fs.writeFileSync(configTomlPath, tomlContent);
  logger.debug(`[deepCodex] config.toml written: ${configTomlPath} (${Object.keys(mcp_servers || {}).length} mcp_servers)`);

  // ★★ 古いものを消す。**書く先だけ変えても、既に置かれている分は読める** (deep.mts と同じ扱い)。
  //   sessions/rollout-*.jsonl も中に入っているので、まとめて外す。
  const stale = path.join(workspacePath, '.codex_home');
  try {
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { recursive: true, force: true });
      logger.info(`[deepCodex] workspace 内の古い CODEX_HOME を削除しました (#419): ${stale}`);
    }
  } catch (err) {
    logger.warn(`[deepCodex] 古い CODEX_HOME を削除できませんでした: ${errorText(err)}`);
  }

  return homePath;
}

/**
 * #307: codex が rotation した auth.json を source (= ~/.codex) に書き戻す。
 *
 * codex は CODEX_HOME (★ #419 で <WORKSPACE_ROOT>/_codex-homes/<agentId>/<roomId>) 配下の auth.json に refresh 後の新トークンを
 * 書き戻すが、prepareCodexHome は起動毎に source からコピー上書きするため rotation 結果が
 * 失われ、使用済み refresh token を引き戻して refresh_token_reused で失敗する。これを防ぐため
 * exec 完了後に CODEX_HOME 側 auth.json を source へ書き戻す。
 *
 * 安全策:
 * - workspace 側が無い → 何もしない
 * - JSON として壊れている → 書き戻さない (cancel/kill 時の partial write 保護)
 * - source と内容一致 → no-op (rotation していない)
 * - 並列 Deep 実行中の clobber 回避は呼び出し側の sole-running guard に委ねる
 *
 * @returns 書き戻したら true
 */
export function writeBackCodexAuth(codexHomePath: string, codexHomeSrcDir: string): boolean {
  try {
    const wsAuth = path.join(codexHomePath, 'auth.json');
    if (!fs.existsSync(wsAuth)) return false;
    const wsContent = fs.readFileSync(wsAuth, 'utf8');
    try {
      JSON.parse(wsContent);
    } catch {
      logger.warn(`[deepCodex] auth.json writeback skipped: workspace auth.json is not valid JSON (partial write?)`);
      return false;
    }
    const srcAuth = path.join(codexHomeSrcDir, 'auth.json');
    const srcContent = fs.existsSync(srcAuth) ? fs.readFileSync(srcAuth, 'utf8') : null;
    if (wsContent === srcContent) return false;
    fs.writeFileSync(srcAuth, wsContent);
    logger.info(`[deepCodex] auth.json rotated → wrote back to ${srcAuth}`);
    return true;
  } catch (err) {
    logger.warn(`[deepCodex] auth.json writeback failed: ${errorText(err)}`);
    return false;
  }
}

/**
 * codex に渡す依頼文。部屋の「Deep の指示」(ダッシュボードで編集する CLAUDE.md、`_room-configs`) があれば先頭に付ける。
 * ★ 2026-10-27 小野さん判断。以前は claude の Deep (--append-system-prompt-file) にしか渡っておらず、codex は cwd の AGENTS.md しか
 *   読まないので、本番の Deep (codex) では書いた指示が効いていなかった。★ workspace の中の CLAUDE.md (AI が書ける場所) は読まない (G-1)
 */
export function buildDeepCodexPrompt(workspacePath: string, prompt: string, preamble = ''): string {
  // ★ preamble (委譲の「このルームに投稿しないで」など) は部屋の指示より前に置く (2026-10-29 改善ループ 20 回目。
  //   依頼文の先頭に置いていたものが、部屋の指示を付けるようになってその後ろに回り、埋もれた)
  const roomInstructions = readRoomConfig(workspacePath, 'CLAUDE.md')?.trim();
  if (!roomInstructions) return `${preamble}${prompt}`;
  return `${preamble}# この部屋の Deep の指示 (管理者が設定)\n\n${roomInstructions}\n\n---\n\n${prompt}`;
}

/**
 * codex exec の spawn args を構築 (= claude -p - 同型の Codex 版)
 */
export function buildCodexExecArgs({ workspacePath, model }: { workspacePath: string; model: string }): string[] {
  return [
    'exec', '-',                                  // stdin から prompt (= claude -p - 同型)
    '--json',                                     // JSONL event stream
    '--sandbox', 'danger-full-access',            // Light v2 同型、network access 含む
    '--dangerously-bypass-approvals-and-sandbox', // approval UI なし
    '--skip-git-repo-check',                      // git repo 制約 skip
    '-C', workspacePath,
    '-m', model,
  ];
}

/**
 * codex exec spawn 時の env を構築
 *
 * - useSubscription=true: OPENAI_API_KEY を env から除外 (= ~/.codex/auth.json で subscription auth)
 * - useSubscription=false + openaiApiKey set: OPENAI_API_KEY を env で渡す (= 従量課金)
 * - useSubscription=false + openaiApiKey unset: env からの伝播もなし (= codex 側で auth fail 期待)
 */
export function buildCodexExecEnv({ codexHomePath, openaiApiKey, useSubscription, baseEnv }: {
  codexHomePath: string;
  openaiApiKey?: string;
  useSubscription: boolean;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  // ★ #565 元にするのは許可した一覧だけ (agent-server の鍵をシェルに渡さない)。API キーは下で明示して足す
  const env: NodeJS.ProcessEnv = { ...(baseEnv || agentChildEnv()), CODEX_HOME: codexHomePath };
  if (useSubscription) {
    delete env.OPENAI_API_KEY;
  } else if (openaiApiKey) {
    env.OPENAI_API_KEY = openaiApiKey;
  }
  return env;
}

type CodexEventLike = {
  type?: string; message?: string; error?: { message?: string } | null;
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number };
  item?: { type?: string; text?: string; server?: string; tool?: string; status?: string; error?: { message?: string } | null; arguments?: unknown; result?: unknown };
};

/** 記録に残す値の頭 (JSON にして n 字まで)。無ければ `-` */
function clip(value: unknown, n: number): string {
  if (value === undefined || value === null) return '-';
  let s: string;
  try { s = typeof value === 'string' ? value : JSON.stringify(value); } catch { s = String(value); }
  return (s ?? '-').slice(0, n);
}

const RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates']);
const NO_RESOURCES = /resources\/(templates\/)?list failed[^\n]*-32601/;

function isNoResourcesError(tool: string | undefined, message: string | undefined): boolean {
  return !!tool && RESOURCE_TOOLS.has(tool) && NO_RESOURCES.test(message ?? '');
}

/**
 * 終了コード 0 のときの標準エラーから、想定どおりの行 (資料の一覧の -32601、上の説明) を除いた残り。
 * ★ ほかの行は残す (#567: 道具が起動しなかった理由などがここに出る)
 */
export function unexpectedStderr(stderr: string): string {
  return stderr.split(/\r?\n/).filter((l) => l.trim() && !NO_RESOURCES.test(l)).join('\n').trim();
}

/**
 * ★ #567 ログに残す codex のイベント。エラー (error / turn.failed) と道具の呼び出しの結果だけ。ほかは null
 */
export function describeCodexEvent(event: CodexEventLike | null | undefined): { level: 'info' | 'warn'; line: string } | null {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'error') return { level: 'warn', line: `[DeepCodex] error: ${String(event.message ?? JSON.stringify(event)).slice(0, 300)}` };
  // ★ 使用量 (改善ループ 15 回目。以前は記録しておらず、Deep の費用が言えなかった)
  if (event.type === 'turn.completed') {
    const u = event.usage ?? {};
    return { level: 'info', line: `[DeepCodex] turn completed, usage: input=${u.input_tokens} cached=${u.cached_input_tokens ?? '-'} output=${u.output_tokens} reasoning=${u.reasoning_output_tokens ?? '-'}` };
  }
  if (event.type === 'turn.failed') return { level: 'warn', line: `[DeepCodex] turn.failed: ${String(event.error?.message ?? JSON.stringify(event)).slice(0, 300)}` };
  const it = event.item;
  if (event.type === 'item.completed' && it?.type === 'mcp_tool_call') {
    const failed = it.status === 'failed' || !!it.error;
    // ★ 10-16: codex 0.162.1 から、AI が codex 備え付けの「資料の一覧」(list_mcp_resources 等) を呼ぶ。
    //   tealus-mcp は資料を持たないので -32601 (無い) が返る = 想定どおり。warn にすると Deep のたびに 3 行出ていた
    if (failed && isNoResourcesError(it.tool, it.error?.message)) {
      return { level: 'info', line: `[DeepCodex] mcp_tool_call: server=${it.server ?? '?'} tool=${it.tool} — この MCP は資料を持たない (想定どおり)` };
    }
    return {
      level: failed ? 'warn' : 'info',
      line: `[DeepCodex] mcp_tool_call ${failed ? 'FAILED' : 'OK'}: server=${it.server ?? '?'} tool=${it.tool ?? '?'} status=${it.status ?? '?'}`
        + (it.error?.message ? ` error=${it.error.message.slice(0, 200)}` : '')
        // ★ 失敗したときだけ、引数と結果の頭を残す (改善ループ 148。status=failed だけでは理由が分からなかった)。成功には残さない
        + (failed ? ` args=${clip(it.arguments, 200)} result=${clip(it.result, 200)}` : ''),
    };
  }
  if (event.type === 'item.completed' && it?.type === 'error') {
    return { level: 'warn', line: `[DeepCodex] item error: ${JSON.stringify(it).slice(0, 300)}` };
  }
  return null;
}

/**
 * JSONL line buffer: stdout chunk を行単位に切って parse する
 *
 * codex exec --json は 1 line = 1 JSON event の JSONL を stdout に流す。
 * Node stream の chunk は line 境界で来ないため、次 chunk まで buffer 必要。
 *
 * - append(chunk): chunk を保持、完成行を parse 結果として返す (invalid 行は { __parseError } で返す)
 * - flush(): 最終 残 buffer を flush (= proc close 時)
 */
export class JsonlLineBuffer {
  buffer = '';

  append(chunk: string): CodexJsonlEvent[] {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || ''; // 最後は incomplete or 空
    const results: CodexJsonlEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        results.push(JSON.parse(trimmed));
      } catch {
        results.push({ __parseError: true, raw: trimmed });
      }
    }
    return results;
  }

  flush(): CodexJsonlEvent[] {
    const trimmed = this.buffer.trim();
    this.buffer = '';
    if (!trimmed) return [];
    try {
      return [JSON.parse(trimmed)];
    } catch {
      return [{ __parseError: true, raw: trimmed }];
    }
  }
}

/**
 * codex JSONL event から user 向け最終 agent message を抽出する pattern (= Light v2 同型)
 *
 * codex は 1 turn で agent_message を multi-emit:
 *   - 中間: thinking aloud / 「次は X を読みます」narration
 *   - 最後の非空: 実 user 向け回答 (要約 / 結論)
 *   - 最後: 空文字列 ("" = turn 終了 signal)
 *
 * 「最後の非空 agent_message を採用」が正しい (= lightV2.mts 確立済 pattern)。
 */
export function isAgentMessageEvent(event: CodexJsonlEvent | null | undefined): boolean {
  // 一般化: item.completed type === 'agent_message'、もしくは直接 type === 'agent_message'
  if (event && event.type === 'item.completed' && event.item && event.item.type === 'agent_message') {
    return true;
  }
  if (event && event.type === 'agent_message') {
    return true;
  }
  return false;
}

/**
 * 異常終了 (終了コードが 0 でない・取れない) のときは、答えの後ろに一言添える (2026-10-30 小野さん判断 H)。
 * ★ 最後の答えが途中の独り言のことがある。ただ正常終了の終わり方を確かめられたのが 1 件だけなので、
 *   捨てると正しい答えまで消すおそれがある → 捨てずに「怪しい」と分かるようにする
 */
export function withExitNote(text: string, code: number | null): string {
  if (code === 0) return text;
  return `${text}\n\n⚠️ 途中で終わった可能性があります (終了コード ${code ?? '不明'})。答えが途中までなら、もう一度頼んでください`;
}

export function extractAgentMessageText(event: CodexJsonlEvent | null | undefined): string {
  if (event && event.item && typeof event.item.text === 'string') {
    return event.item.text;
  }
  if (event && typeof event.text === 'string') {
    return event.text;
  }
  return '';
}

/**
 * #292 follow-up (6/13 19:08 テスト（自動) dogfood で Deep Codex も LightV2 と同 pattern
 * の duplicate 確認):
 * LLM が send_message tool で自 room へ post した event か判定 → 真なら最終 auto-post
 * を skip して 2 件返信を防止する flag を立てる。
 *
 * codex CLI JSON event は LightV2 codex SDK と同形式想定:
 * `{ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'send_message',
 *   status: 'completed', result: { content: [{ type: 'text', text: '{"message":{"room_id":...}}' }] }}}`
 */
export function isToolCallSendMessageToOwnRoom(event: CodexJsonlEvent | null | undefined, roomId: string): boolean {
  if (!event || event.type !== 'item.completed' || !event.item) return false;
  if (event.item.type !== 'mcp_tool_call') return false;
  // ★ 判定の中身は sentToOwnRoom 1 つ (改善ループ 70、#649 B-4。Light と同じ関数・テストあり)
  return sentToOwnRoom(event.item, roomId);
}

/** 自分の部屋へ送った本文 (送っていなければ null)。最後の答えがもう届いているかを中身で決めるために控える (2026-12-04 監査 4) */
export function ownRoomSentTextOfEvent(event: CodexJsonlEvent | null | undefined, roomId: string): string | null {
  if (!event || event.type !== 'item.completed' || !event.item) return null;
  if (event.item.type !== 'mcp_tool_call') return null;
  return ownRoomSentText(event.item, roomId);
}

/**
 * 長いメッセージを分割 (= deep.mts 同型)
 */
// ★ 改善ループ 144: 中身は 1 か所 (lib/splitMessage.mts)。改行の位置で切る
export { splitMessage };

export interface ProcessDeepCodexParams {
  roomId: string;
  prompt: string;
  workspacePath: string;
  agentId?: string | null;
  mcpServers?: McpServersConfig;
  suppressAutoPost?: boolean;
  /** 部屋の Deep の指示より前に置く前置き (委譲の決まりなど) */
  preamble?: string;
}

/**
 * Deep Codex Agent でメッセージを処理 (= deep.mts processDeep の Codex 版 mirror)
 *
 * 返り値: 最終 agent message 本文 (無ければ null。timeout / cancel / safety net 経路は
 * 旧実装同様 undefined で resolve — 呼び出し側は falsy 判定のみに依存すること)
 */
export async function processDeepCodex({ roomId, prompt, workspacePath, agentId, mcpServers, suppressAutoPost = false, preamble = '' }: ProcessDeepCodexParams): Promise<string | null | undefined> {
  return new Promise<string | null | undefined>((resolve) => {
    // #295: 委譲 (runAgent) 経由は suppressAutoPost=true。自室へ投稿/エラー通知せず本文を
    //       resolve で返し、デリゲーターが委譲元へ機械配送する (委譲先に残さない)。
    const postTarget = (txt: string) => (suppressAutoPost ? Promise.resolve() : botApi.pushMessage(roomId, txt));
    // MCP servers: 明示指定なければ Light v2 同型 builder で構築 (= tealus + workspace-fs + room/global merge)
    const finalMcpServers = mcpServers || buildLightV2McpConfig(workspacePath);

    // CODEX_HOME 準備 (= auth.json copy + config.toml 生成)
    // ★ 名前を関数 codexHomePath() と分ける (同じ名前で隠すと読み違える)
    const codexHome = prepareCodexHome(workspacePath, finalMcpServers);

    const useSubscription = (config.DEEP_CODEX_AUTH || 'subscription') === 'subscription';
    // ★ 既定は config.mts の 1 か所だけ (ここに別の値を持つと、既定を上げたときに取り残される。2027-01-01 まで gpt-5.4 が残っていた)
    const model = config.AGENT_DEEP_CODEX_MODEL;
    const args = buildCodexExecArgs({ workspacePath, model });
    const spawnEnv = buildCodexExecEnv({
      codexHomePath: codexHome,
      openaiApiKey: config.OPENAI_API_KEY,
      useSubscription,
    });

    logger.info(`Deep Codex Agent starting: codex ${args.slice(0, 6).join(' ')}... auth=${useSubscription ? 'subscription' : 'api-key'} model=${model}`);
    const fullPrompt = buildDeepCodexPrompt(workspacePath, prompt, preamble);
    // ★ 改善ループ 151: 末尾の言葉の表は字数だけ (毎回同じ 2 万字で、記録の約 6 割を占めていた)
    logger.debug(`Deep Codex Agent full prompt (${fullPrompt.length} 字):\n${promptForLog(fullPrompt)}`);

    botApi.pushStatus(roomId, 'analyzing', '高度な分析中...').catch(() => {});

    // ★ #423 起動する codex は config で決める (PATH 任せだと node_modules/.bin が勝つ)
    const proc: TealusChildProcess = spawn(config.CODEX_BIN, args, {
      cwd: workspacePath,
      shell: process.platform === 'win32',
      timeout: config.DEEP_TIMEOUT,
      env: spawnEnv,
    });

    deepRegistry.register(roomId, proc);

    proc.stdin!.write(fullPrompt);
    proc.stdin!.end();

    proc._tealusCancelled = false;
    proc._tealusWorkspacePath = workspacePath;

    const lineBuffer = new JsonlLineBuffer();
    let lastAgentMessage: string | null = null;
    // #292 follow-up: LLM が自 room へ send_message tool で post した場合、最終 auto-post を skip (= 2 件返信防止)
    let llmSentToOwnRoom = false;
    const ownRoomSent: string[] = [];
    let deliveredFile = false;   // ファイル・画像を渡す道具が成功したか (改善ループ 153、lightV2 と同じ)
    // ★ #645 この回で画像を部屋に出したか / 始めた時刻 (時間切れのとき、作った画像を拾うため)
    let imagesPosted = 0;
    const startedAt = Date.now();
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(async () => {
      timedOut = true;
      logger.warn(`Deep Codex Agent timeout (${config.DEEP_TIMEOUT}ms)`);
      await botApi.pushStatus(roomId, 'idle').catch(() => {});
      // ★ #645 内蔵の画像生成で作ったが投稿前に切れた画像を出す (2026-11-05 に 9 枚できて投稿 0 枚だった)。
      //   この回でまだ 1 枚も画像を出していないときだけ (出していれば二重になる)。自動投稿を止めている経路 (委譲) では出さない
      let leftover = 0;
      if (!suppressAutoPost && imagesPosted === 0) {
        leftover = await postLeftoverImages(codexHome, startedAt, (buf, name) => botApi.pushImage(roomId, buf, name)).catch(() => 0);
        if (leftover > 0) logger.warn(`[DeepCodex] 時間切れの前に作った画像 ${leftover} 枚を投稿しました (room=${roomId})`);
      }
      await postTarget(leftover > 0
        ? `⚠ タイムアウトしました（${Math.round(config.DEEP_TIMEOUT / 1000)}秒超過）。それまでに作れた画像 ${leftover} 枚を投稿しました (確認前のものです)。続きは「続きを作って」と頼んでください。`
        : `⚠ タイムアウトしました（${Math.round(config.DEEP_TIMEOUT / 1000)}秒超過）。タスクが複雑すぎる可能性があります。`).catch(() => {});
      try { proc.kill('SIGTERM'); } catch {}
      if (process.platform === 'win32' && proc.pid) {
        try { spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { shell: true }); } catch {}
        deepRegistry.sweepByWorkspacePath(workspacePath, roomId);
      }
      // safety net (= deep.mts と同型 10s 後 force resolve)
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null && !proc._tealusSafetyNetFired) {
          proc._tealusSafetyNetFired = true;
          logger.warn(`Deep Codex Agent safety net fired: process still alive 10s after timeout sweep (room=${roomId}, pid=${proc.pid}). Forcing resolve to unblock room queue.`);
          deepRegistry.unregister(roomId);
          resolve(undefined);
        }
      }, 10000);
    }, config.DEEP_TIMEOUT);
    proc._tealusTimer = timer;

    proc.stdout!.on('data', (data: Buffer) => {
      const chunk = data.toString();
      const events = lineBuffer.append(chunk);
      for (const event of events) {
        if (event.__parseError) continue;
        // ★ #567 エラーと道具の呼び出しはログに残す (以前は返事しか拾わず、失敗の原因が残らなかった)
        const described = describeCodexEvent(event);
        if (described) logger[described.level](described.line);
        if (isAgentMessageEvent(event)) {
          const text = extractAgentMessageText(event);
          if (text && text.trim()) {
            lastAgentMessage = text;
          }
        }
        if (isImagePostToolCall(event)) imagesPosted++;
        // #292 follow-up: 自 room send_message tool 検出 (= 2 件返信防止 flag)
        if (event?.type === 'item.completed' && event.item?.type === 'mcp_tool_call' && isDeliveryToolCall(event.item)) deliveredFile = true;
        const ownSent = ownRoomSentTextOfEvent(event, roomId);
        if (ownSent !== null) ownRoomSent.push(ownSent);
        if (!llmSentToOwnRoom && ownSent !== null) {
          llmSentToOwnRoom = true;
          logger.info(`[DeepCodex] LLM sent_message to own room ${roomId} (= 2 件返信防止 flag、最終 auto-post skip)`);
        }
      }
    });

    proc.stderr!.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on('close', async (code) => {
      clearTimeout(timer);
      deepRegistry.unregister(roomId);
      // ★ #567 終了コード 0 でも標準エラーは残す (道具が起動しなかった理由などがここに出る。以前は 0 なら捨てていた)
      // ★ 10-16 資料の一覧の -32601 (想定どおり) は除く
      const rest = code === 0 ? unexpectedStderr(stderr) : '';
      if (rest) logger.warn(`[DeepCodex] stderr (exit 0): ${rest.slice(-500)}`);

      // flush 残 buffer
      const finalEvents = lineBuffer.flush();
      for (const event of finalEvents) {
        if (event.__parseError) continue;
        // ★ #567 エラーと道具の呼び出しはログに残す (以前は返事しか拾わず、失敗の原因が残らなかった)
        const described = describeCodexEvent(event);
        if (described) logger[described.level](described.line);
        if (isAgentMessageEvent(event)) {
          const text = extractAgentMessageText(event);
          if (text && text.trim()) lastAgentMessage = text;
        }
        if (event?.type === 'item.completed' && event.item?.type === 'mcp_tool_call' && isDeliveryToolCall(event.item)) deliveredFile = true;
        const ownSent = ownRoomSentTextOfEvent(event, roomId);
        if (ownSent !== null) ownRoomSent.push(ownSent);
        if (!llmSentToOwnRoom && ownSent !== null) {
          llmSentToOwnRoom = true;
          logger.info(`[DeepCodex] LLM sent_message to own room ${roomId} (= 2 件返信防止 flag、最終 auto-post skip)`);
        }
      }

      // #307: codex が rotation した auth.json を source (~/.codex) に書き戻す。並列 Deep 実行中の
      //       clobber を避けるため sole-running 時 (他室の Deep が無い) のみ。内容不変/壊れた時は no-op。
      if (deepRegistry.count() === 0) {
        writeBackCodexAuth(codexHome, getDefaultCodexHome());
      }

      if (proc._tealusCancelled) {
        logger.info(`Deep Codex Agent close after cancel (code ${code}) — skip post-processing`);
        resolve(undefined);
        return;
      }

      if (proc._tealusSafetyNetFired) {
        logger.info(`Deep Codex Agent close after safety net (code ${code}) — skip post-processing`);
        resolve(undefined);
        return;
      }

      await botApi.pushStatus(roomId, 'idle').catch(() => {});

      if (timedOut) {
        resolve(undefined);
        return;
      }

      if (code !== 0 && !lastAgentMessage) {
        // pre-α (#292 follow-up): subscription auth 切れを検出して user に案内
        // ★ #422 認証以外も分類する。分からないものは「分からない」と出す
        //   (2026-09-06: codex が古いだけなのに「サインインが切れました」と案内し、
        //    利用者を無駄なブラウザログインに送り込んだ)
        const authResult = detectCodexAuthError(stderr);
        if (authResult.isAuth || authResult.kind) {
          logger.error(`[DeepCodex] 起動に失敗 (${authResult.kind}): ${stderr.slice(0, 500)}`);
          await postTarget(buildCodexErrorUserMessage(authResult)).catch((err) => logger.error(`[DeepCodex] auth error notice NOT delivered to room ${roomId}: ${errorText(err)}`));
          resolve(null);
          return;
        }
        logger.error(`Deep Codex Agent failed (code ${code}): ${stderr.slice(0, 200)}`);
        await postTarget(`❌ エラーが発生しました: ${stderr.slice(0, 200) || 'Unknown error'}`).catch((err) => logger.error(`[DeepCodex] error notice NOT delivered to room ${roomId}: ${errorText(err)}`));
        resolve(null);
        return;
      }

      // ★ 異常終了でも答えがあれば捨てずに、途中で終わった可能性を添える (2026-10-30 小野さん判断 H)
      if (lastAgentMessage) lastAgentMessage = withExitNote(lastAgentMessage, code);

      if (lastAgentMessage) {
        // #295: 委譲経由は自室投稿せず本文を return (デリゲーターが委譲元へ配送)
        if (suppressAutoPost) {
          logger.info(`[DeepCodex] suppressAutoPost: return ${lastAgentMessage.length} chars without posting to room ${roomId} (delegation)`);
        } else if (llmSentToOwnRoom && finalAlreadyDelivered(lastAgentMessage, ownRoomSent, deliveredFile)) {
          // ★ 送ったのが途中経過だけで、最後の答えが本体のときは飛ばさない (2026-12-04 監査 4)
          // #292 follow-up: LLM が tool で自 room へ既に投函済の場合 auto-post を skip (= 2 件返信防止)
          logger.info(`[DeepCodex] skip auto-post: LLM already sent_message to own room ${roomId} (final response ${lastAgentMessage.length} chars skipped)`);
        } else {
          const content: string = lastAgentMessage;
          // #303: pushMessage は失敗時に throw する。close ハンドラ内で握らず throw すると
          //       resolve に到達せず Promise がハングするため try/catch で封じ込め、
          //       成功時のみ「sent」、失敗時は「NOT delivered」を明示ログ (偽 sent 防止)。
          try {
            if (content.length > 4000) {
              const chunks = splitMessage(content, 4000);
              for (const chunk of chunks) {
                await botApi.pushMessage(roomId, chunk);
              }
            } else {
              await botApi.pushMessage(roomId, content);
            }
            logger.info(`Deep Codex Agent response sent (${content.length} chars)`);
          } catch (err) {
            logger.error(`[DeepCodex] response NOT delivered to room ${roomId} (${content.length} chars): ${errorText(err)}`);
          }
        }
      } else {
        logger.warn(`Deep Codex Agent close without agent_message (code ${code}), stderr: ${stderr.slice(0, 200)}`);
        await postTarget('応答が取得できませんでした。').catch((err) => logger.error(`[DeepCodex] empty-response notice NOT delivered to room ${roomId}: ${errorText(err)}`));
      }
      resolve(lastAgentMessage || null);
    });

    proc.on('error', async (err) => {
      clearTimeout(timer);
      deepRegistry.unregister(roomId);
      await botApi.pushStatus(roomId, 'idle').catch(() => {});
      // pre-α (#292 follow-up): spawn 段階で auth 切れも検出 (= まれ event)
      const authResult = detectCodexAuthError(err.message);
      if (authResult.isAuth || authResult.kind) {
        logger.error(`[DeepCodex] spawn 失敗 (${authResult.kind}): ${err.message}`);
        await postTarget(buildCodexErrorUserMessage(authResult)).catch((err) => logger.error(`[DeepCodex] auth error notice NOT delivered to room ${roomId}: ${errorText(err)}`));
        resolve(null);
        return;
      }
      logger.error(`Deep Codex Agent spawn error: ${err.message}`);
      await postTarget(`❌ Deep Codex Agent の起動に失敗しました: ${err.message}`).catch((e) => logger.error(`[DeepCodex] spawn error notice NOT delivered to room ${roomId}: ${e instanceof Error ? e.message : String(e)}`));
      resolve(null);
    });
  });
}
