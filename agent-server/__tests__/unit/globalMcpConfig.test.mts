/**
 * 全体の MCP の設定 (agent-server/mcp_config.json) の読み方 — リファクタリングループ 30 (12-01)
 *
 * ★ 3 か所 (Light v2・部屋の MCP・設定の画面) が別々に読んでいた。置き場の決め方もずれていて、
 *   設定の画面だけが AGENT_MCP_CONFIG_PATH を見た (テストでは画面が書く所と AI が読む所が別のファイルになった)。
 *   BOM 付き (メモ帳で保存) だと 3 か所とも読めなかった
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globalMcpConfigPath, readGlobalMcpConfig, loadGlobalMcpServers } from '../../src/lib/globalMcpConfig.mts';

let dir: string;
let file: string;
const saved = process.env.AGENT_MCP_CONFIG_PATH;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmcp-'));
  file = path.join(dir, 'mcp_config.json');
  process.env.AGENT_MCP_CONFIG_PATH = file;
});
afterEach(() => {
  if (saved === undefined) delete process.env.AGENT_MCP_CONFIG_PATH; else process.env.AGENT_MCP_CONFIG_PATH = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('globalMcpConfig', () => {
  it('置き場は AGENT_MCP_CONFIG_PATH (無ければ agent-server/mcp_config.json)', () => {
    expect(globalMcpConfigPath()).toBe(file);
    delete process.env.AGENT_MCP_CONFIG_PATH;
    expect(path.basename(globalMcpConfigPath())).toBe('mcp_config.json');
  });

  it('無ければ null / 空', () => {
    expect(readGlobalMcpConfig()).toBeNull();
    expect(loadGlobalMcpServers()).toEqual({});
  });

  it('★ BOM 付きでも読み、filesystem を外し、${VAR} を実体にする', () => {
    process.env.GMCP_TEST_TOKEN = 'tok';
    fs.writeFileSync(file, String.fromCharCode(0xfeff) + JSON.stringify({ mcpServers: {
      filesystem: { command: 'fs' },
      db: { command: 'dbhub', env: { TOKEN: '${GMCP_TEST_TOKEN}' } },
    } }));
    expect(loadGlobalMcpServers()).toEqual({ db: { command: 'dbhub', env: { TOKEN: 'tok' } } });
    // 設定の画面には書いたままを返す (filesystem も ${VAR} もそのまま)
    expect(readGlobalMcpConfig()).toEqual({ mcpServers: { filesystem: { command: 'fs' }, db: { command: 'dbhub', env: { TOKEN: '${GMCP_TEST_TOKEN}' } } } });
    delete process.env.GMCP_TEST_TOKEN;
  });

  it('壊れていれば投げる (呼ぶ側が警告の文面を決める)', () => {
    fs.writeFileSync(file, '{壊');
    expect(() => loadGlobalMcpServers()).toThrow();
    expect(() => readGlobalMcpConfig()).toThrow();
  });
});
