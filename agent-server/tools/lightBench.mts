/**
 * Light v2 を「本番と同じ組み立て」で 1 回走らせ、秒数と読んだ量を出す (2026-12-04 性能の改善ループ)。
 *
 * ★ 部屋には何も投稿しない (答えは標準出力に出すだけ)。agent-server を再起動せずに、指示文や設定の案を比べるための道具。
 * ★ 走らせるのは作業ツリーのコード。本番で動いている agent-server とは別のプロセス。
 *
 * 使い方 (agent-server の中で):
 *   node tools/lightBench.mts <roomId> "<依頼>" [--extra <指示文に足すファイル>] [--config '<JSON>'] [--label 名前]
 */
import fs from 'node:fs';
import path from 'node:path';
import { Codex } from '@openai/codex-sdk';
import * as config from '../src/config.mts';
import { buildLightV2McpConfig, buildLightV2CodexOptions } from '../src/agents/lightV2.mts';
import { loadSystemPrompt } from '../src/lib/systemPrompt.mts';
import { loadOrganonPolysemeForPrompt } from '../src/lib/organonContext.mts';
import { loadVocabForPrompt } from '../src/lib/vocabContext.mts';
import { partsFor } from '../src/lib/promptKnowledge.mts';
import { todayLine } from '../src/lib/todayLine.mts';
import { warmTealusMcpLaunch } from '../src/lib/tealusMcpLaunch.mts';
import * as botApi from '../src/lib/botApi.mts';
import { loadRecent } from '../src/lib/recentContext.mts';
import { needsKnowledge, needsDbKnowledge } from '../src/lib/knowledgeNeed.mts';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const [roomId, question] = args;
if (!roomId || !question) {
  console.error('usage: node tools/lightBench.mts <roomId> "<依頼>" [--extra file] [--config json] [--label name]');
  process.exit(2);
}
const label = flag('--label') ?? 'run';
const extra = flag('--extra') ? fs.readFileSync(flag('--extra')!, 'utf8') : '';
const extraConfig = flag('--config') ? JSON.parse(flag('--config')!) : {};
const botId = flag('--bot') ?? 'a9674587-f4c8-4513-9039-61804ad4861a';
const workspacePath = path.join(config.WORKSPACE_ROOT ?? 'C:/app/tealus-workspaces', botId, roomId);

const parts = partsFor('lightV2');
let systemPrompt = parts.includes('system') ? loadSystemPrompt() : '';
if (extra) systemPrompt += `\n\n${extra.trim()}`;
const afterSystem = systemPrompt;   // 言葉の表は、直近を読んでから載せるかを決める (下)
systemPrompt += `\n\n## ワークスペース\nファイル操作ツールを使う際は、以下のパスを使ってください:\n${workspacePath.replace(/\\/g, '/')}`;
systemPrompt += `\n\n## 今日\n${todayLine()}`;
// 部屋の直近 (本番は dispatcher が載せる)。--no-recent で以前の形
let recent = '';
let knowledge = true;
let dbKnowledge = true;
if (!args.includes('--no-recent')) {
  await botApi.login();
  const r = await loadRecent(roomId, flag('--request-id'));
  recent = r.block;
  // 部屋に足した道具の有無は見ていない (bench は道具を足していない部屋で使う)
  if (!args.includes('--knowledge')) {
    const input = { hasRoomTools: false, recentTypes: r.types, isReply: false, requestHasMedia: false, text: question };
    knowledge = needsKnowledge(input);
    dbKnowledge = knowledge && needsDbKnowledge(input);   // 社内 DB 用の表は DB の話のときだけ (12-05。本番の dispatcher と同じ)
  }
}
if (knowledge) {
  const k = (dbKnowledge && parts.includes('organon') ? loadOrganonPolysemeForPrompt() : '') + (parts.includes('vocab') ? loadVocabForPrompt() : '');
  systemPrompt = afterSystem + k + systemPrompt.slice(afterSystem.length);
}
const fullPrompt = `${systemPrompt}\n\n---\n\nユーザーの質問: 現在のルーム ID: ${roomId}${recent}\n\nユーザーの質問: ${question}`;

if (!args.includes('--npx')) await warmTealusMcpLaunch();   // 本番は起動時に 1 回調べてある。--npx で以前の起こし方
const mcp = buildLightV2McpConfig(workspacePath);
const opts = buildLightV2CodexOptions(mcp);
opts.config = { ...(opts.config as Record<string, unknown>), ...extraConfig } as typeof opts.config;
const codex = new Codex(opts);
const thread = codex.startThread({
  model: config.AGENT_LIGHT_MODEL,
  workingDirectory: workspacePath,
  sandboxMode: 'danger-full-access',
  approvalPolicy: 'never',
  skipGitRepoCheck: true,
});

const t0 = Date.now();
const sec = (): string => ((Date.now() - t0) / 1000).toFixed(1);
const tools: string[] = [];
let firstTool = '';
let answer = '';
let usage: Record<string, number> = {};
const { events } = await thread.runStreamed(fullPrompt);
for await (const ev of events as AsyncGenerator<{ type: string; item?: Record<string, unknown>; usage?: Record<string, number>; error?: unknown }>) {
  if (ev.type === 'item.started' && ev.item && ev.item.type !== 'agent_message' && ev.item.type !== 'reasoning') {
    if (!firstTool) firstTool = sec();
    tools.push(`${sec()}s ${String(ev.item.type)}:${String(ev.item.tool ?? ev.item.command ?? '').slice(0, 60)}`);
  }
  if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') answer = String(ev.item.text ?? '');
  if (ev.type === 'turn.completed') usage = ev.usage ?? {};
  if (ev.type === 'turn.failed' || ev.type === 'error') console.log(`[${label}] FAILED`, JSON.stringify(ev).slice(0, 500));
}
console.log(JSON.stringify({
  label, total_sec: Number(sec()), first_tool_sec: Number(firstTool || 0), tools: tools.length,
  input: usage.input_tokens, cached: usage.cached_input_tokens, output: usage.output_tokens,
  prompt_chars: fullPrompt.length, knowledge, dbKnowledge, thread: thread.id,
}));
console.log(tools.join('\n'));
console.log(`--- answer ---\n${answer}`);
process.exit(0);
