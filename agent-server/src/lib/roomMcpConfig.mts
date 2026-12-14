/**
 * 部屋の道具の設定 (mcp_config.json) の読み方 — 構造の見直し 14 (2026-12-14)
 *
 * ★ Light v2 (agents/lightV2)・Deep (agents/deep)・部屋の MCP (mcp/roomMcpManager: 会話モード・Light v1) の 3 か所が
 *   同じ手順を別々に書いていた。安全の決まりが約束だけだったので、ここに 1 本にする:
 *   1. 新しい置き場 (_room-configs) からだけ読む (G-1。AI が書ける workspace からは読まない)
 *   2. ${VAR} を実体にする (#419。設定には参照だけを書き、実体は .env)
 *   3. tealus は使わない (改善ループ 9 回目の F。中継の向け先と機械の資格は本体班が組み立てる)
 * ★ 読めない・壊れているときは空を返す (部屋の道具が無いだけで、依頼は止めない)
 */
import { logger } from './logger.mts';
import { errorText } from './logFormat.mts';
import { expandEnvRefs } from './envRefs.mts';
import { readRoomConfigJson, roomConfigPath } from './roomConfigPaths.mts';

export function loadRoomMcpServers<T = unknown>(
  workspacePath: string,
  { tag, dropTealus = true }: { tag: string; dropTealus?: boolean },
): Record<string, T> {
  const raw = readRoomConfigJson<{ mcpServers?: Record<string, T> }>(workspacePath, 'mcp_config.json');
  if (!raw?.mcpServers) return {};
  try {
    const servers = expandEnvRefs(raw.mcpServers);
    if (dropTealus && servers.tealus) {
      logger.warn(`[${tag}] 部屋の mcp_config.json の tealus は使わない (本体班の組み立てを優先): ${roomConfigPath(workspacePath, 'mcp_config.json')}`);
      delete servers.tealus;
    }
    return servers;
  } catch (err) {
    logger.warn(`[${tag}] 部屋の mcp_config.json を読めません: ${errorText(err)}`);
    return {};
  }
}
