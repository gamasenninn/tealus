/**
 * Light v2 Agent — codex-sdk backed (#258)
 *
 * 現 Light v1 (`@openai/agents` SDK in-process) の並列 alternative。
 * Light の v2 (AGENT_LIGHT_BACKEND の既定。`/light2` は 2026-12-04 から `/light` の別名)、`@openai/codex-sdk` 経由で codex CLI を spawn (SDK が hide)、
 * MCP ecosystem (tealus / filesystem / tavily 等) を共有して agent 動作。
 *
 * 設計判断:
 * - thread lifecycle: per-message 都度新規 (Light v1 の D4 哲学と同じ、session 持たない)
 * - MCP config: 動的 (Codex({ config: { mcp_servers } }) で per-request 注入)
 * - approval policy: 'never' (Tealus chat に approval UI なし、Light v1 と同方針)
 * - sandbox: 'workspace-write' (workspace 内 file 操作は許可、外部は不可)
 */
import { splitMessage } from '../lib/splitMessage.mts';
import type {
  Codex as CodexClass,
  CodexOptions,
  ThreadEvent,
  ThreadItem,
  McpToolCallItem,
} from '@openai/codex-sdk';
import * as config from '../config.mts';
import { logger } from '../lib/logger.mts';
import { ownRoomSentText, finalAlreadyDelivered, isDeliveryToolCall } from '../lib/ownRoomSend.mts';
import * as botApi from '../lib/botApi.mts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMemoryForPrompt } from '../memory/fileMemory.mts';
import { loadOrganonPolysemeForPrompt } from '../lib/organonContext.mts';
import { loadVocabForPrompt } from '../lib/vocabContext.mts';
import { partsFor } from '../lib/promptKnowledge.mts';
import { loadSystemPrompt } from '../lib/systemPrompt.mts';
import {
  detectCodexAuthError,
  buildAuthFailUserMessage,
  buildKnownCauseUserMessage,
  strongerCause,
  type CodexAuthErrorResult,
} from '../lib/codexAuthError.mts';
import * as lightRegistry from './lightRegistry.mts';
import { briefError } from '../lib/briefError.mts';
import { tealusApiUrlForCurrentRequester, currentRequester } from '../lib/requesterContext.mts';
import { agentChildEnv, tealusMcpToolEnv } from '../lib/childEnv.mts';
import { FILESYSTEM_MCP_PACKAGE } from '../lib/mcpPackages.mts';
import { tealusMcpLaunch } from '../lib/tealusMcpLaunch.mts';
import { readRoomConfig } from '../lib/roomConfigPaths.mts';
import { loadRoomMcpServers } from '../lib/roomMcpConfig.mts';
import { todayLine } from '../lib/todayLine.mts';
import { moveCodexRollout, codexHomePath } from '../lib/codexRollout.mts';
import { loadGlobalMcpServers } from '../lib/globalMcpConfig.mts';
import { errorText } from '../lib/logFormat.mts';

/** CodexOptions.config (mcp_servers 等) の TOML 互換値型。SDK は型を export していないため
 *  CodexOptions から indexed access で抽出する。 */
type CodexConfigObject = NonNullable<CodexOptions['config']>;

interface McpServerDef {
  command: string;
  args: string[];
  env: Record<string, string>;
  required?: boolean;
  startup_timeout_sec?: number;
}

// codex-sdk は ESM のみ。CommonJS から動的 import で読む
let CodexCtor: typeof CodexClass | null = null;
async function getCodex(): Promise<typeof CodexClass> {
  if (!CodexCtor) {
    const mod = await import('@openai/codex-sdk');
    CodexCtor = mod.Codex;
  }
  return CodexCtor;
}
/**
 * テスト専用: Codex の入れ物を差し替える (LH 段階 0、docs/18 §7)。
 * ★ codex-sdk は動的 import なので Jest の mock が届かず、Codex に渡す直前の前置き全文 (fullPrompt) を見る口がこれしか無い。
 *   本番からは呼ばない。null で元に戻す (次の getCodex がまた本物を読む)
 */
export function _setCodexForTest(ctor: typeof CodexClass | null): void {
  CodexCtor = ctor;
}

// ★ #439 Step 5: loadSystemPrompt は lib/systemPrompt.mts へ移した (light.mts と重複していた)。

/**
 * Light v2 用 MCP 設定を直接構築 (codex SDK 形式 = TOML mcp_servers)
 *
 * 注意: roomMcpManager が持つ MCPServerStdio instances (Light v1 用) からの抽出ではなく、
 * deep.js の createDeepMcpConfig と同型で **設定 source から直接** 構築する。
 * 理由: Light v1 と v2 は別 process group の MCP server を spawn するため、
 * Light v1 の instances から再利用しても意味がない (codex CLI 内部で再 spawn)。
 *
 * 構成:
 *   1. tealus MCP (Bot 認証情報があれば自動追加、Light v1 / Deep と同型)
 *   2. workspace-fs MCP (filesystem、room workspace に root)
 *   3. ルーム固有 MCP (workspace/mcp_config.json があればマージ)
 *   4. グローバル MCP (agent-server/mcp_config.json があればマージ、filesystem は除外)
 */
/**
 * 起動ログ 1 行を組み立てる (2026-09-10)
 *
 * ★ なぜ関数に出したか: 2026-09-10 の朝礼で Light が 400 で落ちたとき
 *   ("The 'gpt-5.4-mini' model is not supported when using Codex with a ChatGPT account")、
 *   ★★ **起動ログに model が無く、どのモデルで走っていたかをログから言えなかった。**
 *   Deep 側は #423 で `model=` を出しており、Light だけ取り残されていた。
 *
 * ★★★ 呼び出し側は **この関数に渡す model と、thread に渡す model を同じ変数にする**こと。
 *   config を 2 回別々に読むと、片方だけ変えたときに静かにずれて**計器が嘘をつく**。
 */
export function formatLightV2StartupLog(args: {
  apiKey: string | undefined;
  mcpServers: string[];
  model: string | undefined;
}): string {
  // ★ model 未設定を空文字で出さない。「出し忘れ」と区別が付かなくなる
  const model = args.model || '(未設定)';
  return `[LightV2] auth=${args.apiKey ? 'API key' : 'subscription'} `
    + `mcp_servers=${args.mcpServers.join(',')} model=${model}`;
}

/**
 * codex の起動オプション。★ #565 子プロセスへ渡す環境変数は許可した一覧だけ (agentChildEnv)。
 *   API キーは apiKey (codex-sdk が CODEX_API_KEY として足す)。subscription なら ~/.codex/auth.json (USERPROFILE / HOME で届く)
 */
type ToolCallLike = { status?: string; server?: string; tool?: string; error?: { message?: string } | null; result?: unknown };

/**
 * 道具の呼び出しを 1 行の記録にする。
 * ★ #567 tealus の道具はエラーを本文 (「エラー: …」) で返す。以前は OK と記録され、FAILED で探しても 0 件に見えた
 *   (100 回中 4 回、どれも 10MB 超の添付)。本文が「エラー」で始まる / MCP の isError は TOOL_ERROR として warn
 */
export function describeToolCall(item: ToolCallLike): { level: 'info' | 'warn'; line: string } {
  const status = item.status || '?';
  const server = item.server || '?';
  const tool = item.tool || '?';
  if (item.error) {
    return { level: 'warn', line: `[LightV2] mcp_tool_call FAILED: server=${server} tool=${tool} status=${status} error=${item.error.message || JSON.stringify(item.error).slice(0, 300)}` };
  }
  if (status === 'failed') {
    return { level: 'warn', line: `[LightV2] mcp_tool_call status=failed: server=${server} tool=${tool} (no error field) item=${JSON.stringify(item).slice(0, 400)}` };
  }
  const result = item.result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
  const firstText = Array.isArray(result?.content) ? result!.content.find((c) => c?.type === 'text')?.text ?? '' : '';
  if (result?.isError || /^\s*エラー/.test(firstText)) {
    return { level: 'warn', line: `[LightV2] mcp_tool_call TOOL_ERROR: server=${server} tool=${tool} status=${status} text=${firstText.slice(0, 200)}` };
  }
  const json = item.result ? JSON.stringify(item.result) : '';
  // ★ 結果の大きさを残す (改善ループ 15 回目)。毎段の入力に積まれるので、費用の主な出どころを後から言えるように
  return { level: 'info', line: `[LightV2] mcp_tool_call OK: server=${server} tool=${tool} status=${status} bytes=${Buffer.byteLength(json)}${json ? '' : ' (no result)'}` };   // ★ 改善ループ 155: 成功した結果の頭 200 字 (投稿の本文・文字起こし・資料の中身) は書かない。大きさで足りる
}

/**
 * ★ 1 便の使用量の 1 行 (改善ループ 15 回目)。以前は input / output だけで、キャッシュが効いた分 (cached) と考えた分 (reasoning) を捨てていた
 *   → 前置きを減らす価値があるかを言えなかった。★ input は便の中の全段の合計 (codex-sdk の turn.completed)
 * ★ 100 万を超えた便は warn (10-17 に 1 便 270 万。道具が付く前に AI がシェルで探し回った)
 */
export const LIGHTV2_USAGE_WARN_TOKENS = 1_000_000;
export function lightV2UsageLine(usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number } | undefined): { level: 'info' | 'warn'; line: string } {
  const u = usage ?? {};
  const base = `[LightV2] turn completed, usage: input=${u.input_tokens} cached=${u.cached_input_tokens ?? '-'} output=${u.output_tokens} reasoning=${u.reasoning_output_tokens ?? '-'}`;
  return (u.input_tokens ?? 0) > LIGHTV2_USAGE_WARN_TOKENS
    ? { level: 'warn', line: `${base} ★ 1 便で ${LIGHTV2_USAGE_WARN_TOKENS.toLocaleString()} を超えた` }
    : { level: 'info', line: base };
}

/**
 * 利用者の Codex の設定 (config.toml) にある MCP の名前 (上の段の [mcp_servers.<名前>] だけ。下の段 .env などは拾わない)。
 * ★ v2 は CODEX_HOME を変えないので、利用者の設定の MCP (Codex のアプリが足した node_repl など) も v2 に付く (12-15 に見つけた)
 */
export function parseCodexMcpServerNames(toml: string): string[] {
  const names: string[] = [];
  for (const m of toml.matchAll(/^\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm)) names.push(m[1] ?? m[2]);
  return names;
}
function readUserCodexMcpServerNames(): string[] {
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return parseCodexMcpServerNames(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
  } catch { return []; }
}

/**
 * LH 段階 0 の「シェル止め」(docs/18 §7 の 0): 試験で v2 を回すときの Codex の設定。元は変えずに写しを返す。
 * - シェル 2 つ (shell_tool・unified_exec) を切る
 * - tealus の道具だけ承認済みにする (read-only では印の無い道具が全部断られる。書く要求は書かない鍵で止まる)
 * - 利用者の設定にしかない MCP (node_repl など) は切る (これで書けた、12-15 実地)
 * ★ サンドボックスの read-only は startThread の側 (processLightV2)。apply_patch と MCP の書く道具はそちらで止まる
 */
export function buildLightV2NoWriteCodexOptions(base: CodexOptions, userMcpNames: string[]): CodexOptions {
  const baseServers = ((base.config as { mcp_servers?: Record<string, CodexConfigObject> } | undefined)?.mcp_servers) ?? {};
  const mcp_servers: Record<string, CodexConfigObject> = { ...baseServers };
  if (mcp_servers.tealus) mcp_servers.tealus = { ...(mcp_servers.tealus as object), default_tools_approval_mode: 'approve' } as CodexConfigObject;
  for (const name of userMcpNames) if (!mcp_servers[name]) mcp_servers[name] = { enabled: false } as CodexConfigObject;
  return { ...base, config: { ...(base.config ?? {}), features: { shell_tool: false, unified_exec: false }, mcp_servers } };
}

/**
 * ★ 12-22 タスク 170 (小野さん「3 つを切ろう」): Codex のアプリが利用者の ~/.codex/config.toml に足したプラグインのうち、
 *   computer-use・unified-computer-use・browser の 3 つ。この 3 つをまとめて切ると、この PC の上でアプリやブラウザを操作する道具
 *   (cua_repl) が消えた (12-22 実測。3 つのどれが出しているかは分けて測っていない)。v2 は CODEX_HOME を変えないので、切らないと本番に付く
 *   (付いていた 20 便で呼ばれたのは 1 回・失敗)。
 * - features.computer_use / browser_use = false では消えない
 * - スライドと表計算の手引き (presentations・spreadsheets) は本番で読まれている。文書と PDF (documents・pdf) も同じ種類なので切らない
 * - ★ 切るのは利用者の config.toml にある名前だけ (監査 26 周目)。アプリを入れていない機械では plugins を渡さない = 今までと同じ動き
 *   (知らない名前を渡したときに Codex が落ちないかは確かめていない)
 * - ★ 名前で切るので、Codex のアプリの更新で名前が変わると外れない。本番の記録に mcp__cua_repl が出たら見直す
 * 詳しくは report/cua-repl-impact-20261222.md (非公開)
 */
export const LIGHTV2_DISABLED_PLUGINS = ['computer-use@openai-bundled', 'unified-computer-use@openai-bundled', 'browser@openai-bundled'] as const;

/** 利用者の Codex の設定にあるプラグインの名前 (上の段の [plugins."<名前>"] だけ。下の段は拾わない) */
export function parseCodexPluginNames(toml: string): string[] {
  const names: string[] = [];
  for (const m of toml.matchAll(/^\[plugins\."([^"]+)"\]\s*$/gm)) names.push(m[1]);
  return names;
}
function readUserCodexPluginNames(): string[] {
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return parseCodexPluginNames(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
  } catch { return []; }
}

export function buildLightV2CodexOptions(mcp_servers: Record<string, CodexConfigObject>): CodexOptions {
  const installed = new Set(readUserCodexPluginNames());
  const plugins: Record<string, CodexConfigObject> = {};
  for (const name of LIGHTV2_DISABLED_PLUGINS) if (installed.has(name)) plugins[name] = { enabled: false } as CodexConfigObject;
  const codexOpts: CodexOptions = { config: Object.keys(plugins).length ? { mcp_servers, plugins } : { mcp_servers }, env: agentChildEnv() };
  const useSubscription = config.LIGHTV2_AUTH === 'subscription';
  if (!useSubscription && config.OPENAI_API_KEY) {
    codexOpts.apiKey = config.OPENAI_API_KEY;
  }
  return codexOpts;
}

/**
 * LH 段階 2 (docs/18 §7.0、12-16 小野さん「A」): 道具なしの Codex に 1 回聞く (① 見立て・④ 確かめ のモデルの口)。
 * - MCP を 1 つも載せない (利用者の設定にしかない MCP も enabled=false)・シェル 2 つを切る・read-only・Web 検索も切る
 * - 決まった形は outputSchema で受ける。timeoutMs で打ち切る (AbortSignal)
 */
export function buildNoToolsCodexOptions(userMcpNames: string[]): CodexOptions {
  const off: Record<string, CodexConfigObject> = {};
  for (const name of userMcpNames) off[name] = { enabled: false } as CodexConfigObject;
  const opts = buildLightV2CodexOptions(off);
  // ★ 12-16: ChatGPT 口座の連携 (codex_apps: Gmail・ドライブ・GitHub など) も Codex が足す道具なので切る (features.apps、既定 true)
  return { ...opts, config: { ...(opts.config ?? {}), features: { shell_tool: false, unified_exec: false, apps: false } } };
}

export async function askCodexNoTools(prompt: string, schema: object, timeoutMs: number, { workingDirectory }: { workingDirectory: string }): Promise<{ text: string; usage: { input: number; cached: number; output: number } | null }> {
  const Codex = await getCodex();
  const codex = new Codex(buildNoToolsCodexOptions(readUserCodexMcpServerNames()));
  const thread = codex.startThread({
    model: config.AGENT_LIGHT_MODEL,
    workingDirectory,
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    skipGitRepoCheck: true,
    webSearchEnabled: false,
    webSearchMode: 'disabled',
    networkAccessEnabled: false,
    modelReasoningEffort: 'low',
  });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const turn = await thread.run(prompt, { outputSchema: schema, signal: ac.signal });
    const u = turn.usage;
    return { text: turn.finalResponse, usage: u ? { input: u.input_tokens, cached: u.cached_input_tokens, output: u.output_tokens } : null };
  } catch (err) {
    if (ac.signal.aborted) throw new Error(`${Math.round(timeoutMs / 1000)} 秒で返らなかった`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 道具の起動を待つ秒数の既定。codex の既定は 10 秒で、npx の手元の写しが無いと間に合わない (tealus-mcp で 16.5 秒の実測) */
const MCP_STARTUP_TIMEOUT_SEC = 60;

/**
 * ★ 2026-12-04 監査 1: tealus 以外の道具にも、起動の待ちを付ける。
 *   12-01 17:00 の社内DB検索で、部屋に足した dbhub-mysql が付かないまま始まり、AI は「利用できない」と答えて終わった。
 *   npx の手元の写しが無く、その依頼の最中に初めて取り込まれていた (10 秒では間に合わない)。記録には失敗の印が残らなかった。
 * - 起動の待ち (startup_timeout_sec) は、書いていなければ 60 秒
 * - `waitUntilReady` (部屋に足した道具): 書いていなければ required = 付くまで待ってから始める。付かなければその回は失敗として出る
 *   (黙って道具なしで始めない)。無くても困らない道具は、部屋の設定に `"required": false` と書けば待たない
 */
function withStartupDefaults(def: CodexConfigObject, waitUntilReady: boolean): CodexConfigObject {
  if (!def || typeof def !== 'object' || Array.isArray(def)) return def;
  const d = { ...(def as Record<string, unknown>) };
  if (d.startup_timeout_sec === undefined) d.startup_timeout_sec = MCP_STARTUP_TIMEOUT_SEC;
  if (waitUntilReady && d.required === undefined) d.required = true;
  return d as CodexConfigObject;
}

export function buildLightV2McpConfig(workspacePath: string | undefined, { tealusApiUrl }: { tealusApiUrl?: string } = {}): Record<string, CodexConfigObject> {
  const mcp_servers: Record<string, CodexConfigObject> = {};

  // 1. Tealus MCP
  if (config.TEALUS_BOT_ID && config.TEALUS_BOT_PASS) {
    const tealusDef: McpServerDef = {
      // ★ 2026-12-04: 手元の写しの場所が分かっていれば node で直接起こす (npx を通すだけで毎回 約 3.3 秒かかっていた)。分からなければ npx
      ...tealusMcpLaunch(),
      // ★ 2026-10-18 codex 0.162.1 は MCP を裏で遅れて付ける。tealus-mcp (npx github:) は起動に 3〜4 秒かかり、
      //   AI が最初に見た一覧に tealus が無いと「接続できない」で諦める (10-17・10-18 の朝礼の議事録)。
      //   required にすると codex は付くまで待ってから始める (付かなければその回は失敗として出る)
      required: true,
      // ★ required と組で要る。codex の既定の待ちは 10 秒で、npx の手元の写しが無い (版を上げた直後など) と
      //   16.5 秒かかり (roomMcpManager の実測)、その間は全部の回が失敗になる
      startup_timeout_sec: MCP_STARTUP_TIMEOUT_SEC,
      env: {
        // ★ #564 依頼した人がいれば中継 (/tealus-scoped/<鍵>) に向ける = 本体がその人の部屋だけに絞る
        // ★ LH 段階 0: CLI は鍵の口でもらった中継の URL を渡す (自分で作った鍵は agent-server の中継が知らない)
        TEALUS_API_URL: tealusApiUrl ?? tealusApiUrlForCurrentRequester(),
        TEALUS_USER_ID: config.TEALUS_BOT_ID,
        TEALUS_PASSWORD: config.TEALUS_BOT_PASS,
        ...tealusMcpToolEnv(),   // ★ #580 画像生成・PDF の vision の鍵 (3 か所で同じ一覧)
        // ★ 2026-12-04 監査 7 (小野さん判断): 作ったファイル (Excel・PDF・グラフの画像) を部屋に渡せるよう、send_file を出す。
        //   添付できるのは「この部屋の作業場所」の中だけ (tealus-mcp の lib/fileGuard: フォルダの外・「.」で始まるもの・鍵らしい名前・上限超えは断る)。
        //   部屋の設定 (_room-configs)・ほかの部屋の作業場所・この機械のほかの場所は対象外。送り先は中継 (#564) が依頼した人の部屋に絞る
        // ★ 12-05 小野さん判断: 依頼した人が分からない便 (古い本体・印の無い便) では渡さない = send_file を出さない。
        // ★ 12-06 小野さん判断 (Q0 の 2 番): トリガーが起こした便では渡せる (毎朝の表を Excel で渡す、のような使い方)。
        //   トリガーの投稿は「トリガー」の口座が頼んだ人として届くので、上の「分からない便」には入らない。
        //   送り先は中継が「トリガー」の口座の入っている部屋に絞る (12-05 はここを「トリガーでは渡さない」と書いていたが、実物は渡せていた)
        //   その便は中継を通らず、送り先が「bot が入っている全部の部屋」まで広がるため (人に頼まれた便は、頼んだ人の部屋に絞られる)。
        //   渡せる種類は本体が成果物に限る (server/src/services/deliverableFile.mts)
        ...(workspacePath && currentRequester() ? { TEALUS_FILE_ROOT: workspacePath.replace(/\\/g, '/') } : {}),
      },
    };
    mcp_servers.tealus = tealusDef as unknown as CodexConfigObject;
  }

  // 2. workspace-fs MCP
  if (workspacePath) {
    const normalizedPath = workspacePath.replace(/\\/g, '/');
    const fsDef: McpServerDef = {
      command: 'npx',
      args: ['-y', FILESYSTEM_MCP_PACKAGE, normalizedPath],
      env: {},
    };
    mcp_servers['workspace-fs'] = withStartupDefaults(fsDef as unknown as CodexConfigObject, false);
  }

  // 3. ルーム固有 MCP (★ G-1 置き場は workspace の外 `_room-configs`。filesystem MCP の root = workspace から読まない)
  if (workspacePath) {
    // ★ 構造の見直し 14: 置き場・${VAR} の実体化 (#419)・tealus を外す (改善ループ 9 回目の F) は lib/roomMcpConfig の 1 か所。
    //   以前は Object.assign で上書きし、部屋の設定に tealus を書くと上の待ちの指定 (required) と中継の向け先が黙って消えた。
    //   本体班の tealus を組めなかった (資格が無い) ときだけ、部屋の tealus を残す (以前と同じ)
    const roomServers = loadRoomMcpServers<CodexConfigObject>(workspacePath, { tag: 'LightV2', dropTealus: !!mcp_servers.tealus });
    // ★ 部屋に足した道具は、その部屋の仕事に要るもの。付くまで待つ (監査 1)
    for (const [name, def] of Object.entries(roomServers)) mcp_servers[name] = withStartupDefaults(def, true);
  }

  // 4. グローバル MCP (filesystem 重複を避けて除外)
  // ★ リファクタリングループ 30: 読み方 (置き場・BOM・${VAR} の実体化 #573・filesystem を外す) は lib/globalMcpConfig の 1 か所
  try {
    for (const [name, def] of Object.entries(loadGlobalMcpServers<CodexConfigObject>())) {
      if (!mcp_servers[name]) mcp_servers[name] = withStartupDefaults(def, false);   // 全体の道具 (検索など) は待ちだけ延ばす。付かなくても依頼は止めない
    }
  } catch (err) {
    const message = errorText(err);
    logger.warn(`[LightV2] Failed to load global MCP config: ${message}`);
  }

  return mcp_servers;
}

interface ToolStatusMapping {
  status: string;
  message: string;
}

/**
 * codex event の tool name → Tealus status mapping (Light v1 TOOL_STATUS_MAP の v2 版)
 */
function mapToolToStatus(item: ThreadItem): ToolStatusMapping | null {
  if (item.type === 'mcp_tool_call') {
    const tool = item.tool;
    const TOOL_MAP: Record<string, ToolStatusMapping> = {
      tavily_search: { status: 'searching', message: '検索中...' },
      get_messages: { status: 'reading', message: 'メッセージ確認中...' },
      search_messages: { status: 'searching', message: 'メッセージ検索中...' },
      get_message_media: { status: 'reading', message: 'メディア取得中...' },
      read_document: { status: 'reading', message: '文書を読み込み中...' },
      send_message: { status: 'sending', message: 'メッセージ送信中...' },
      send_image: { status: 'sending', message: '画像送信中...' },
      list_tags: { status: 'reading', message: 'タグ確認中...' },
      mark_tag_done: { status: 'writing', message: 'タグ更新中...' },
      read_file: { status: 'reading', message: 'ファイル読み込み中...' },
      read_text_file: { status: 'reading', message: 'ファイル読み込み中...' },
      write_file: { status: 'writing', message: 'ファイル書き込み中...' },
      list_directory: { status: 'reading', message: 'ディレクトリ読み込み中...' },
    };
    return TOOL_MAP[tool] || { status: 'processing', message: `${tool} を実行中...` };
  }
  if (item.type === 'command_execution') {
    return { status: 'processing', message: 'コマンド実行中...' };
  }
  if (item.type === 'web_search') {
    return { status: 'searching', message: '検索中...' };
  }
  if (item.type === 'file_change') {
    return { status: 'writing', message: 'ファイル変更中...' };
  }
  return null;
}

export interface ProcessLightV2Args {
  roomId: string;
  prompt: string;
  workspacePath: string;
  suppressAutoPost?: boolean;
  /** 言葉の表 (organon と語彙) を載せるか。書かなければ載せる (lib/knowledgeNeed.mts。2026-12-04 性能 2 周目 C) */
  knowledge?: boolean;
  /** そのうち社内 DB 用の表 (organon) も載せるか。書かなければ載せる (12-05。DB の話のときだけ載せる) */
  dbKnowledge?: boolean;
  /**
   * 部屋に出すものの出口 (LH 段階 0、docs/18 §7 の 0)。渡さなければ今までどおり部屋 (botApi) へ出す。
   * ★ 試験の CLI はここを渡して、途中表示・答え・失敗の知らせを部屋に出さずに受け取る (§4.7「試験で本物の部屋に書かない」)
   */
  output?: LightV2Output;
  /**
   * 試験で回すとき (LH 段階 0)。Codex を read-only で始め、シェルと利用者の設定の MCP を切る (buildLightV2NoWriteCodexOptions)。
   * ★ 本番は渡さない (今までどおり danger-full-access)
   */
  noWrite?: boolean;
  /**
   * 便のあとで Codex の会話の記録を移す先 (LH 段階 0)。渡さなければ部屋の置き場 (codexHomePath)。
   * ★ 試験の CLI は ~/.tealus/local-harness/ の下を渡し、試験の分を本番の部屋の記録に混ぜない (docs/18 §8 の 11)
   */
  rolloutDir?: string;
  /** tealus の道具の接続先 (LH の CLI が鍵の口でもらった中継の URL)。渡さなければ今までどおり (依頼した人がいれば中継) */
  tealusApiUrl?: string;
  /**
   * その回だけ足す道具 (12-16 LH の CLI --tools-from。ほかの部屋の道具を読むだけの形にして借りる、lh/borrowTools)。
   * 部屋に足した道具と同じく付くまで待つ。★ 本番は渡さない
   */
  extraMcpServers?: Record<string, CodexConfigObject>;
  /**
   * ★ 12-16 (docs/18 §7.0.1 の「範囲の外」): ChatGPT 口座の連携 (codex_apps) を切る (features.apps=false)。
   *   Codex は口座でつないだ連携 (Gmail で送る・GitHub に書き込む・ドライブなど) を、こちらの道具の一覧とは別の道で足す。
   *   小野さん「試験で確かめるだけ。本番はまだ」→ LH の CLI (--no-apps) からだけ渡す。渡さなければ本番と同じ
   */
  noApps?: boolean;
}

/** v2 が部屋に出すときに使う 2 つ (botApi と同じ形) */
export interface LightV2Output {
  pushStatus: (roomId: string, status: string, message?: string) => Promise<unknown>;
  pushMessage: (roomId: string, content: string) => Promise<unknown>;
  /**
   * ★ 12-17 (docs/18 §7.0.1 の 2): 道具が終わるたびに名前と成否を受け取る口。LH のハーネスだけが渡す (本番は渡さない)。
   *   途中表示 (pushStatus) は名前しか分からず成否が無いので、別の口にした。投げても便は止めない
   */
  onToolResult?: (r: LightV2ToolResult) => void;
}

/** 道具 1 回の名前と成否 (中身は渡さない。部屋の本文を試験の記録に写さないため) */
export interface LightV2ToolResult {
  kind: 'mcp' | 'command' | 'web_search' | 'file_change';
  /** mcp は「server.tool」、command はシェルの文の頭 80 字 */
  name: string;
  ok: boolean;
}

/**
 * 終わった道具の item を名前と成否にする。道具でない item は null。
 * ★ mcp の成否は記録の行 (describeToolCall) と同じ決め方 (本文が「エラー」で始まるのも失敗、#567)
 */
export function toolResultOf(item: ThreadItem): LightV2ToolResult | null {
  if (item.type === 'mcp_tool_call') {
    const d = describeToolCall(item as ToolCallLike);
    return { kind: 'mcp', name: `${item.server || '?'}.${item.tool || '?'}`, ok: d.level === 'info' };
  }
  if (item.type === 'command_execution') {
    return { kind: 'command', name: (item.command || '').trim().slice(0, 80), ok: item.status === 'completed' && (item.exit_code ?? 0) === 0 };
  }
  if (item.type === 'web_search') return { kind: 'web_search', name: 'web_search', ok: true };
  if (item.type === 'file_change') return { kind: 'file_change', name: 'file_change', ok: item.status === 'completed' };
  return null;
}

/**
 * v2 が Codex に渡す前置き全文 (LH 段階 0 で processLightV2 の中から取り出した。docs/18 §7)。
 * ★ 中身・並べ方は取り出す前と 1 字も同じ (__tests__/unit/lightV2FullPrompt.test.mts が固定している)。
 *   CLI (tealus-lh) も同じものを呼んで、本番と同じ前置きを作る (写しを作らない、docs/18 §2 の 2)
 */
export function buildLightV2FullPrompt({ prompt, workspacePath, knowledge = true, dbKnowledge = true }: {
  prompt: string; workspacePath: string; knowledge?: boolean; dbKnowledge?: boolean;   // ★ 型は processLightV2 と同じ (作業場所は必ず渡す。空の文字なら部屋の指示とワークスペースの節が無い)
}): string {
  // memory + system prompt 構築
  // ★ #439 Step 3: 何を載せるかは宣言表 (promptKnowledge) に聞く。
  //   並べ方 (system → ルーム固有 → 記憶 → organon → 語彙) はここに残す。
  //   ★★ 表を 1 か所直せば Light v1 / v2 / 委譲が同時に追随する = 片方だけ直る事故が消える。
  const parts = partsFor('lightV2');
  let systemPrompt = parts.includes('system') ? loadSystemPrompt() : '';
  // ルーム固有 Light プロンプト (Light v1 と parity、#258 follow-up)
  if (parts.includes('roomPrompt') && workspacePath) {
    // ★ G-1 置き場は workspace の外 (AI が書ける場所から指示を読まない)
    const roomPrompt = (readRoomConfig(workspacePath, 'light_prompt.md') ?? '').trim();
    if (roomPrompt) systemPrompt += `\n\n## ルーム固有の指示\n${roomPrompt}`;
  }
  if (parts.includes('memory')) {
    const memory = loadMemoryForPrompt(workspacePath);
    if (memory) systemPrompt += `\n\n## 記憶\n${memory}`;
  }
  // #276 follow-up: organon polyseme.sql_mapping を DB 検索精度向上のため inject
  if (knowledge && dbKnowledge && parts.includes('organon')) systemPrompt += loadOrganonPolysemeForPrompt();
  // vocab inject: STT vocab (別名→正規名) を OCR/文章読みの正規化用に inject (opt-in)
  if (knowledge && parts.includes('vocab')) systemPrompt += loadVocabForPrompt();
  if (workspacePath) {
    const normalizedPath = workspacePath.replace(/\\/g, '/');
    systemPrompt += `\n\n## ワークスペース\nファイル操作ツールを使う際は、以下のパスを使ってください:\n${normalizedPath}`;
  }

  // ★ 改善ループ 141: 今日の日付 (v2 には時刻の道具が無い。タスクの期限を「明日まで」から直すときに使う)
  systemPrompt += `

## 今日
${todayLine()}`;

  return `${systemPrompt}\n\n---\n\nユーザーの質問: ${prompt}`;
}

/**
 * Light v2 でメッセージを処理
 */
export async function processLightV2({ roomId, prompt, workspacePath, suppressAutoPost = false, knowledge = true, dbKnowledge = true, output, noWrite = false, rolloutDir, tealusApiUrl, extraMcpServers, noApps = false }: ProcessLightV2Args): Promise<string | null> {
  // ★ LH 段階 0: 部屋に出すもの (途中表示・答え・失敗の知らせ) は全部この出口を通す。渡されなければ部屋 (botApi) へ
  const out: LightV2Output = output ?? { pushStatus: botApi.pushStatus, pushMessage: botApi.pushMessage };
  let lastAgentMessage: string | null = null;
  // ★★★ #431 stream の途中で原因が分かったら覚えておく。**最後の例外より確かなことがある** ——
  //   2026-09-11 の採用者環境では、断定的な 400 本文が先に来て、両義な codex の落ち跡が後に来た。
  let streamCause: CodexAuthErrorResult | null = null;
  // #292 follow-up: LLM が同 room へ send_message tool を call した場合は、
  // 最終 response auto-post を skip (= cross-room delegation の「2 件返信」防止、
  // 6/13 12:40 業務メモ dogfood で観察)
  let llmSentToOwnRoom = false;
  const ownRoomSent: string[] = [];
  let deliveredFile = false;   // ファイル・画像を渡す道具が成功したか (途中経過のあとの「添付しました」を締めと見てよいか。改善ループ 153)
  // 中断 (#250 の Light 版): /agent/cancel が isCancelled を立てて codex を sweep kill する。
  // 後始末は必ず finally で行う (loop 内 return もあるため)。
  lightRegistry.register(roomId, { workspacePath });
  // ★ 会話の記録 (rollout) を走り終えたら部屋の置き場へ移すため、会話を覚えておく (2026-10-27、承認 12)
  let lightThread: { id: string | null } | null = null;
  try {
    const Codex = await getCodex();

    // codex SDK 初期化
    // 認証 path 2 通り:
    //   1. OPENAI_API_KEY 設定済 + LIGHTV2_AUTH != 'subscription' → API key 認証
    //      (usage-based billing、production 向き、default)
    //   2. LIGHTV2_AUTH='subscription' → apiKey 渡さず ~/.codex/auth.json で
    //      ChatGPT subscription 認証 (Plus/Pro/Team 持ち、API cost 0、dogfood 向き)
    //
    // Light v1 / Router は依然 OPENAI_API_KEY を使うため、env 自体は unset しない。
    // Light v2 だけ subscription に向けるには LIGHTV2_AUTH=subscription を設定。
    const mcp_servers = buildLightV2McpConfig(workspacePath, { tealusApiUrl });
    for (const [name, def] of Object.entries(extraMcpServers ?? {})) mcp_servers[name] = withStartupDefaults(def, true);
    const baseOpts = noWrite
      ? buildLightV2NoWriteCodexOptions(buildLightV2CodexOptions(mcp_servers), readUserCodexMcpServerNames())
      : buildLightV2CodexOptions(mcp_servers);
    const codexOpts: CodexOptions = noApps
      ? { ...baseOpts, config: { ...(baseOpts.config ?? {}), features: { ...((baseOpts.config as { features?: Record<string, boolean> } | undefined)?.features ?? {}), apps: false } } }
      : baseOpts;
    const codex = new Codex(codexOpts);
    // ★ model は 1 か所で決めて、ログと thread の両方に同じ変数を使う (2026-09-10)。
    //   2 回読むと片方だけ変わって計器が嘘をつく。
    const lightModel = config.AGENT_LIGHT_MODEL;
    logger.info(formatLightV2StartupLog({
      apiKey: codexOpts.apiKey, mcpServers: Object.keys(mcp_servers), model: lightModel,
    }));

    // memory + system prompt 構築 → 前置き全文。codex は system prompt を thread option で取らないので、user prompt 先頭に注入
    // ★ LH 段階 0 で buildLightV2FullPrompt へ取り出した。組み立てる時点 (thread を作る前) は取り出す前と同じ
    const fullPrompt = buildLightV2FullPrompt({ prompt, workspacePath, knowledge, dbKnowledge });

    // thread 開始 (per-message 都度新規)
    // sandboxMode='danger-full-access' を試行: workspace-write + networkAccessEnabled=true
    // でも tealus MCP (network 必要) が「user cancelled」で fail し、workspace-fs MCP
    // (network 不要) のみ動作する症状を観測 (5/7 14:30 verify)。sandbox restriction が
    // localhost への HTTP call を依然 block している可能性。
    // danger-full-access で fix すれば sandbox 確定 → 後で fine-grained config 探求。
    // Tealus は agent-server 上で trusted execution context なので、最終的にも
    // この sandboxMode で問題ない (codex の本来用途は untrusted code execution、
    // Tealus AI agent は trusted code path)。
    const thread = codex.startThread({
      model: lightModel,   // ★ 上のログと同じ変数 (2026-09-10)
      workingDirectory: workspacePath,
      sandboxMode: noWrite ? 'read-only' : 'danger-full-access',   // ★ LH 段階 0: 試験は read-only (apply_patch と MCP の書く道具が断られる)
      approvalPolicy: 'never',
      skipGitRepoCheck: true,
    });
    lightThread = thread;

    await out.pushStatus(roomId, 'thinking', '考え中...').catch(() => {});


    const { events } = await thread.runStreamed(fullPrompt);

    // turn completed 後に MCP child process cleanup 等で発生する parse error は
    // 応答自体に影響しないため、turn 完了フラグで判定して warn に格下げする
    let turnCompleted = false;
    let turnFailedMessage: string | null = null;
    try {
      for await (const event of events as AsyncGenerator<ThreadEvent>) {
        // 中断されていたら以降の event を捨てる。tool 実行の合間に必ず通るので、
        // sweep kill が届く前でも「これ以上部屋に書かない」ところまでは即座に効く。
        if (lightRegistry.isCancelled(roomId)) {
          logger.info(`[LightV2] cancelled room=${roomId}: stream 消費を打ち切り`);
          break;
        }
        try {
          if (event.type === 'item.started') {
            const mapped = mapToolToStatus(event.item);
            if (mapped) {
              await out.pushStatus(roomId, mapped.status, mapped.message).catch(() => {});
              const startedItem = event.item as ThreadItem & { tool?: string; command?: string };
              logger.info(`[LightV2] tool start: ${event.item.type} (${(startedItem.tool || startedItem.command || '').slice(0, 120)})`);   // シェルの文は切っていなかった (最大 723 字。改善ループ 155)
            }
          } else if (event.type === 'item.completed') {
            if (out.onToolResult) {
              const tr = toolResultOf(event.item);
              if (tr) { try { out.onToolResult(tr); } catch (e) { logger.warn(`[LightV2] onToolResult threw: ${(e as Error).message}`); } }
            }
            if (event.item.type === 'agent_message') {
              // codex は agent_message を 1 turn で複数回 emit する (#260 dogfood で判明):
              //   - 最初/中間: 「これから X します」「次は Y を読みます」(thinking aloud、tool 呼び前後の narration)
              //   - 最後の非空: 実際の user 向け回答 (要約 / 結論 等)
              //   - 最後: 空文字列 ("" turn 終了 signal、新 codex SDK の behavior)
              //
              // 旧実装 (accumulate) は thinking aloud 全部 concat → user が最初に
              // 「直近の room メッセージを確認して...」等の前置きを見て「要約されてない」
              // と誤認する UX bug が発生 (5/8 dogfood)。
              //
              // **「最後の非空 agent_message を採用」**が正しい (空文字列で上書きしない、
              // ただし非空が来たら overwrite で前の thinking aloud を捨てる)。
              if (event.item.text && event.item.text.trim()) {
                lastAgentMessage = event.item.text;
              }
              await out.pushStatus(roomId, 'thinking', '考え中...').catch(() => {});
            } else if (event.item.type === 'mcp_tool_call') {
              // MCP tool call の result/error 詳細を log (debug 用)
              const mcpItem: McpToolCallItem = event.item;
              const described = describeToolCall(mcpItem as ToolCallLike);
              logger[described.level](described.line);
              // #292 follow-up: LLM が send_message tool で自 room へ投函していたら、
              // 最終 response auto-post の重複を skip するため flag を立てる
              // ★ 判定は sentToOwnRoom 1 つ (改善ループ 70、#649 B-4。Deep と同じ関数・テストあり)
              // ★ 送った本文も控える (2026-12-04 監査 4)。最後の答えがもう届いているかを中身で決めるため (finalAlreadyDelivered)
              if (isDeliveryToolCall(mcpItem)) deliveredFile = true;
              const ownSent = ownRoomSentText(mcpItem, roomId);
              if (ownSent !== null) {
                ownRoomSent.push(ownSent);
                if (!llmSentToOwnRoom) {
                  llmSentToOwnRoom = true;
                  logger.info(`[LightV2] LLM sent_message to own room ${roomId} (= 2 件返信防止 flag)`);
                }
              }
              await out.pushStatus(roomId, 'thinking', '考え中...').catch(() => {});
            } else {
              const mapped = mapToolToStatus(event.item);
              if (mapped) {
                await out.pushStatus(roomId, 'thinking', '考え中...').catch(() => {});
                logger.info(`[LightV2] tool end: ${event.item.type}`);
              }
            }
          } else if (event.type === 'turn.completed') {
            turnCompleted = true;
            { const u = lightV2UsageLine(event.usage); logger[u.level](u.line); }
          } else if (event.type === 'turn.failed') {
            turnFailedMessage = event.error?.message || 'unknown';
            logger.error(`[LightV2] turn failed: ${turnFailedMessage}`);
            const failCause = detectCodexAuthError(turnFailedMessage);
            if (failCause.kind && !streamCause) streamCause = failCause;
          } else if (event.type === 'error') {
            // pre-α (#292 follow-up): ChatGPT subscription auth 切れを検出し user に案内
            const authResult = detectCodexAuthError(event.message);
            if (authResult.isAuth) {
              logger.error(`[LightV2] auth failed (${authResult.kind}): ${event.message}`);
              await out.pushMessage(roomId, buildAuthFailUserMessage()).catch(() => {});
              await out.pushStatus(roomId, 'idle').catch(() => {});
              return null;
            }
            // ★ #431 分類できた原因は覚えておき、最後に部屋へ出す 1 行に使う。
            //   ★★ ここでは投げない (このあと例外で catch に落ちるので、2 通出てしまう)
            streamCause = strongerCause(streamCause, authResult);   // ★ 12-07: 一緒に出るだけの行で、断定できる原因を上書きしない
            logger.error(`[LightV2] stream error (${authResult.kind ?? '不明'}): ${event.message}`);
          }
        } catch (eventErr) {
          const message = eventErr instanceof Error ? eventErr.message : String(eventErr);
          logger.warn(`[LightV2] event handler error: ${message}`);
        }
      }
    } catch (streamErr) {
      // turn completed 後の cleanup parse error (Windows 日本語環境で taskkill
      // 出力が JSONL stream に混入する codex SDK の既知の挙動) は応答に影響なし、
      // warn に格下げして flow 継続。turn 未完了で error 出た場合は throw する。
      const message = streamErr instanceof Error ? streamErr.message : String(streamErr);
      if (turnCompleted) {
        // pre-α (#292 follow-up): post-turn の parse error は cleanup phase、auth check skip 明示
        logger.warn(`[LightV2] post-turn stream error (ignored, response captured, auth check skipped): ${briefError(message)}`);
      } else {
        throw streamErr;
      }
    }

    // 中断されていたら応答は捨てる。status idle と「⏹ 応答を中断しました。」は
    // /agent/cancel 側が出すので、ここでは投稿しない (二重に出さない)。
    if (lightRegistry.isCancelled(roomId)) {
      logger.info(`[LightV2] cancelled room=${roomId}: 応答を破棄 (${lastAgentMessage?.length || 0} chars)`);
      return null;
    }
    // ★ turn.failed は SDK が投げないので、ここで失敗として投げる (下の catch の案内に乗せる)。途中の独り言を答えにしない
    const failure = turnFailureError(turnCompleted, turnFailedMessage);
    if (failure) throw failure;

    // 最終 response 送信
    if (lastAgentMessage) {
      // #295: 委譲 (runAgent) からの呼出は suppressAutoPost=true。自室投稿せず本文を return し、
      //       デリゲーターが委譲元へ機械配送する (委譲先には残さない)。
      if (suppressAutoPost) {
        logger.info(`[LightV2] suppressAutoPost: return ${lastAgentMessage.length} chars without posting to room ${roomId} (delegation)`);
      } else if (llmSentToOwnRoom && finalAlreadyDelivered(lastAgentMessage, ownRoomSent, deliveredFile)) {
        // #292 follow-up: LLM が tool で自 room へ既に投函済の場合 auto-post を skip (= 2 件返信防止)
        // ★ 送ったのが途中経過だけで、最後の答えが本体のときは飛ばさない (2026-12-04 監査 4)
        logger.info(`[LightV2] skip auto-post: LLM already sent_message to own room ${roomId} (final response ${lastAgentMessage.length} chars skipped)`);
      } else {
        const content = lastAgentMessage;
        if (content.length > 4000) {
          const chunks = splitMessage(content, 4000);
          for (const chunk of chunks) await out.pushMessage(roomId, chunk);
        } else {
          await out.pushMessage(roomId, content);
        }
        logger.info(`Light v2 response sent to room ${roomId} (${content.length} chars)`);
      }
    } else {
      logger.warn(`[LightV2] no final agent message captured for room ${roomId}`);
      if (!suppressAutoPost) {
        await out.pushMessage(roomId, '応答が取得できませんでした。再度お試しください。');
      }
    }
    await out.pushStatus(roomId, 'idle').catch(() => {});
    return lastAgentMessage || null;
  } catch (err) {
    const message = errorText(err);
    // 中断由来の例外 (sweep kill で stream が途中で壊れる) はエラーとして扱わない。
    // ★ auth 判定より先に置く — kill 由来の壊れ方を auth 切れと誤読しないため。
    if (lightRegistry.isCancelled(roomId)) {
      // ★ 全文を出さない。codex を kill すると models JSON を丸ごと含む 16 万字級の
      //   エラーが返り、1 行でその日のログの過半を占める (2026-08-30 実測: 164,976 文字 = 62%)。
      //   意図的に捨てるエラーなので、頭 300 字と全長だけ残す。
      logger.info(`[LightV2] cancelled room=${roomId}: 中断由来の stream error を無視 (${briefError(message)})`);
      return null;
    }
    // pre-α (#292 follow-up): 外側 catch でも auth 切れを検出
    const authResult = detectCodexAuthError(message);
    if (authResult.isAuth) {
      logger.error(`[LightV2] auth failed (${authResult.kind}): ${message}`);
      await out.pushStatus(roomId, 'idle').catch(() => {});
      try {
        await out.pushMessage(roomId, buildAuthFailUserMessage());
      } catch (pushErr) {
        const pushMessage = pushErr instanceof Error ? pushErr.message : String(pushErr);
        logger.error(`Failed to send auth error message: ${pushMessage}`);
      }
      return null;
    }
    logger.error(lightV2ErrorLogLine(message, streamCause));
    await out.pushStatus(roomId, 'idle').catch(() => {});
    // #295: 委譲経由 (suppressAutoPost) の時はエラー文を委譲先に残さない。デリゲーターが
    //       runAgent の throw として捕捉し委譲元へ通知する。throw して呼出元に伝える。
    if (suppressAutoPost) {
      throw err;
    }
    try {
      // ★ 部屋には全文を投げない。codex が落ちると 16 万字が user に届く (2026-08-30 実測)
      // ★★ #431 原因が分かっているときは案内に差し替える。分からないときは生の抜粋のまま
      await out.pushMessage(roomId, buildLightV2FailureMessage({
        streamCause,
        finalCause: authResult,
        rawExcerpt: briefError(message, 500),
      }));
    } catch (pushErr) {
      const pushMessage = pushErr instanceof Error ? pushErr.message : String(pushErr);
      logger.error(`Failed to send error message: ${pushMessage}`);
    }
    return null;
  } finally {
    lightRegistry.unregister(roomId);
    // ★ 会話の記録 (本文・画像入り) を、利用者のホームの .codex から部屋の置き場 (`_codex-homes`) へ移す (2026-10-27 小野さん判断)
    if (lightThread?.id && rolloutDir) moveCodexRollout(lightThread.id, rolloutDir);   // ★ LH 段階 0: 試験の分は別の置き場へ
    else if (lightThread?.id && workspacePath) moveCodexRollout(lightThread.id, codexHomePath(workspacePath));
  }
}

/**
 * turn.failed を失敗として投げる中身 (2026-10-29)。turn が終わる前に turn.failed が来ていたら Error、ほかは null。
 * ★ codex-sdk の runStreamed は turn.failed を流すだけで投げない。以前はログだけで先へ進み、途中の独り言があれば
 *   それが答えとして投稿された。案内が出たのは、たまたま Windows の taskkill の出力で SDK が投げたときだけだった
 */
export function turnFailureError(turnCompleted: boolean, failedMessage: string | null): Error | null {
  if (turnCompleted || !failedMessage) return null;
  return new Error(`Codex turn failed: ${failedMessage}`);
}

/**
 * ★ Light v2 が落ちたときのログの 1 行 (2026-10-16)。
 * 最後の例外は codex を止めたときの taskkill の出力の混入 (`Failed to parse item: 成功: PID …`) のことがあり、
 * 本当の原因は stream の途中の error にしか無い。分かっていれば最後の行にも添える (最後の行だけ読んで誤読しない)。
 */
export function lightV2ErrorLogLine(message: string, streamCause: CodexAuthErrorResult | null): string {
  const cause = streamCause?.kind ? ` (原因=${streamCause.kind}、直前の stream error を参照)` : '';
  return `Light v2 Agent error${cause}: ${briefError(message)}`;
}

/**
 * ★★★★ #431 Light v2 が落ちたときに部屋へ出す 1 行を決める (2026-09-12)。
 *
 * ★ 情報は **2 つのタイミング**で来る。2026-09-11 の採用者環境がその実例:
 * ```
 * ① stream の途中  400 「そのモデルは ChatGPT アカウントの codex では使えない」 ★ 断定的
 * ② 最後の例外      codex_models_manager: failed to refresh available models      ★★ 両義 (#431)
 * ```
 * ★★★ **先に来る ① の方が確かなことが多い** (相手のサービスが名指ししている)。
 * ② は codex が落ちた跡で、**モデルが原因でも CLI が古くても同じ行**が出る。
 *
 * ★★★★★ **分からないときは差し替えない。** 案内文にすると
 * 「AI の起動に失敗しました。ログを確認してください」になり、**生の抜粋より情報が減る**。
 */
export function buildLightV2FailureMessage(args: {
  streamCause: CodexAuthErrorResult | null;
  finalCause: CodexAuthErrorResult;
  rawExcerpt: string;
}): string {
  // ★ 途中で分かった原因を先に使う (#431)。ただし途中がモデル一覧の行 (一緒に出るだけ) で、最後が断定できる原因なら最後を使う (12-07)
  const first = args.streamCause ? strongerCause(args.finalCause, args.streamCause) : args.finalCause;
  const known = (first ? buildKnownCauseUserMessage(first) : null) ?? buildKnownCauseUserMessage(args.finalCause);
  return known ?? `Light v2 でエラーが発生しました: ${args.rawExcerpt}`;
}

// ★ 改善ループ 144: 中身は 1 か所 (lib/splitMessage.mts)。改行の位置で切る
export { splitMessage };

// #292 plug interface contract (= 統一 processLight 名で export、processLightV2 alias 維持で後方互換)
export const processLight = processLightV2;
