/**
 * 消した部屋の AI 設定が残っていないか — 構造の見直し 19 (2026-12-14)
 *
 * ★ 部屋の AI 設定は <WORKSPACE_ROOT>/_room-configs/<agentId>/<roomId>/ のファイル、部屋は DB。部屋を消しても
 *   設定のファイルは残る。同じ id の部屋はもう作られないので害は小さいが、道具の設定 (mcp_config.json) に
 *   ${VAR} の参照が残る。まず数えるだけ (消すかは数を見てから決める)
 * ★ 読むだけ。ファイルの中身は読まない
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Finding } from './doctor.mts';
import { ROOM_CONFIG_DIR_NAME } from './roomConfigPaths.mts';

/** _room-configs の下の部屋の id (agent ごとに重複しうる)。無ければ空 */
export function listRoomConfigRoomIds(workspaceRoot: string): string[] {
  const base = path.join(workspaceRoot, ROOM_CONFIG_DIR_NAME);
  if (!fs.existsSync(base)) return [];
  const out: string[] = [];
  for (const agent of fs.readdirSync(base, { withFileTypes: true })) {
    if (!agent.isDirectory()) continue;
    for (const room of fs.readdirSync(path.join(base, agent.name), { withFileTypes: true })) {
      if (room.isDirectory()) out.push(room.name);
    }
  }
  return out;
}

export function judgeOrphanRoomConfigs(configRoomIds: string[], existingRoomIds: Set<string> | null): Finding {
  const id = 'room-configs-orphan';
  // ★ RLS のもとでは、利用者の決まっていない接続から部屋が 1 つも見えないことがある。0 件を「全部消えた」と読まない
  if (!existingRoomIds || existingRoomIds.size === 0) {
    return { id, level: 'info', detail: `部屋の AI 設定 ${configRoomIds.length} 件が、消した部屋のものかは確かめていません (DB から部屋が見えません。RLS のもとでは agent-server の口座から部屋は見えない)`, fix: '数えるには部屋の一覧を読める口座が要る (docs/17 §3.4 の範囲を広げるかは未決)' };
  }
  const orphans = configRoomIds.filter((r) => !existingRoomIds.has(r));
  if (orphans.length === 0) {
    return { id, level: 'info', detail: `部屋の AI 設定 ${configRoomIds.length} 件は、どれも今ある部屋のものです`, fix: '部屋を消したときは、その設定も消してよい' };
  }
  const shown = [...new Set(orphans)].slice(0, 5).join(', ');
  return { id, level: 'warn', detail: `消した部屋の AI 設定が ${orphans.length} 件残っています (例: ${shown})`, fix: `${ROOM_CONFIG_DIR_NAME}/<agentId>/<部屋の id> を確かめて、要らなければ消す (今は自動では消さない)` };
}
