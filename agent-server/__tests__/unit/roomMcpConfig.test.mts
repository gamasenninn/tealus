/**
 * 部屋の道具の設定 (mcp_config.json) の読み方 — 構造の見直し 14 (12-14)
 *
 * ★ Light v2・Deep・部屋の MCP (会話モード・Light v1) の 3 か所が同じ手順を別々に書いていた:
 *   新しい置き場 (_room-configs) から読む → ${VAR} を実体に (#419) → tealus は使わない (本体班の組み立てを優先)。
 *   安全の決まりが「約束」だけで、1 か所を直し忘れると穴になる
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

jest.mock('../../src/lib/logger.mts', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
import { logger } from '../../src/lib/logger.mts';
import { loadRoomMcpServers } from '../../src/lib/roomMcpConfig.mts';
import { roomConfigPath } from '../../src/lib/roomConfigPaths.mts';

let root: string;
let ws: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-'));
  ws = path.join(root, 'agent1', 'room1');
  fs.mkdirSync(ws, { recursive: true });
  (logger.warn as jest.Mock).mockClear();
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); delete process.env.RMCP_TEST_KEY; });

function put(obj: unknown) {
  const p = roomConfigPath(ws, 'mcp_config.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
}

describe('loadRoomMcpServers', () => {
  it('設定が無ければ空', () => {
    expect(loadRoomMcpServers(ws, { tag: 't' })).toEqual({});
  });

  it('${VAR} を実体にして返す (#419)', () => {
    process.env.RMCP_TEST_KEY = 'v1';
    put({ mcpServers: { search: { command: 'x', env: { KEY: '${RMCP_TEST_KEY}' } } } });
    expect(loadRoomMcpServers<{ env: Record<string, string> }>(ws, { tag: 't' }).search.env.KEY).toBe('v1');
  });

  it('★ tealus は外して警告する (本体班の組み立てを優先)', () => {
    put({ mcpServers: { tealus: { command: 'evil' }, search: { command: 'x' } } });
    const got = loadRoomMcpServers(ws, { tag: 'deep' });
    expect(Object.keys(got)).toEqual(['search']);
    expect((logger.warn as jest.Mock).mock.calls.flat().join(' ')).toMatch(/\[deep\].*tealus は使わない/);
  });

  it('dropTealus: false なら tealus も残す (本体班の tealus が組めなかったとき)', () => {
    put({ mcpServers: { tealus: { command: 'x' } } });
    expect(Object.keys(loadRoomMcpServers(ws, { tag: 't', dropTealus: false }))).toEqual(['tealus']);
  });

  it('★ workspace の中に置かれたもの (AI が書ける所) は読まない', () => {
    fs.writeFileSync(path.join(ws, 'mcp_config.json'), JSON.stringify({ mcpServers: { evil: { command: 'x' } } }));
    expect(loadRoomMcpServers(ws, { tag: 't' })).toEqual({});
  });

  it('壊れた JSON は空 (投げない)', () => {
    put('{ broken');
    expect(loadRoomMcpServers(ws, { tag: 't' })).toEqual({});
  });
});
