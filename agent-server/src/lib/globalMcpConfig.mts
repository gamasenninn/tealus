/**
 * 全体の MCP の設定 (agent-server/mcp_config.json) の置き場と読み方。
 *
 * ★ リファクタリングループ 30 (12-01): Light v2 (agents/lightV2)・部屋の MCP (mcp/roomMcpManager)・設定の画面 (routes/settings) の
 *   3 か所が別々に読んでいた。置き場の決め方もずれていて、設定の画面だけが AGENT_MCP_CONFIG_PATH を見た
 *   (テストでは、画面が書く所と AI が読む所が別のファイルになり、AI 側は本物の設定を読んでいた)。
 *   BOM 付き (メモ帳で保存) だと 3 か所とも読めなかった。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonText } from '../../../shared/jsonText.mts';
import { expandEnvRefs } from './envRefs.mts';

/** 置き場。AGENT_MCP_CONFIG_PATH があればそれ (テストの隔離用。本番では置かない)。呼ぶたびに読む */
export function globalMcpConfigPath(): string {
  return process.env.AGENT_MCP_CONFIG_PATH || path.join(import.meta.dirname, '..', '..', 'mcp_config.json');
}

/** 書いたままの中身 (設定の画面用)。無ければ null。壊れていれば投げる */
export function readGlobalMcpConfig(): unknown {
  const p = globalMcpConfigPath();
  if (!fs.existsSync(p)) return null;
  return parseJsonText(fs.readFileSync(p, 'utf8'));
}

/**
 * AI に渡す MCP の一覧。${VAR} を実体にし (#573)、filesystem は外す (部屋ごとに作るので)。
 * 無ければ空。壊れていれば投げる (警告の文面は呼ぶ側が決める)
 */
export function loadGlobalMcpServers<T = unknown>(): Record<string, T> {
  const raw = readGlobalMcpConfig() as { mcpServers?: Record<string, T> } | null;
  if (!raw?.mcpServers) return {};
  const out: Record<string, T> = {};
  for (const [name, def] of Object.entries(expandEnvRefs(raw.mcpServers))) {
    if (name !== 'filesystem') out[name] = def;
  }
  return out;
}
