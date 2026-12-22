/**
 * LH 段階 0 (docs/18 §7 の 0「シェル止め」) — 試験で v2 を回すときに、Codex 自身が書けないようにする。
 * ★ 12-15 に codex 0.177.4 で実地に確かめたこと (scratchpad の codex exec、本番には触れていない):
 *   - シェルは features.shell_tool と features.unified_exec の 2 つ。両方切ってもファイルは作れた
 *     (利用者の ~/.codex/config.toml にある node_repl の MCP で書いた / それも切ると apply_patch で書いた)
 *   - サンドボックスを read-only にすると apply_patch も MCP の書く道具も断られ、ファイルはできなかった
 *   - ★ read-only では「読むだけ」の印 (readOnlyHint) が無い MCP の道具は全部「承認が要る」で断られる (5/7 の「user cancelled」の正体)。
 *     tealus-mcp には印が無い → tealus だけ default_tools_approval_mode="approve" にする (書く要求は書かない鍵で止まる)
 *   - workspace-fs (server-filesystem) は読む道具に印があるので、read-only でも読めて書けない
 * ★ noWrite を渡さなければ今までどおり (danger-full-access・機能も道具もそのまま) = 本番の動きは変えない
 */
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../src/lib/botApi.mts', () => ({
  pushStatus: jest.fn(async () => {}), pushMessage: jest.fn(async () => {}), sendMessage: jest.fn(async () => {}), clearStatus: jest.fn(async () => {}),
}));
jest.mock('../../src/lib/systemPrompt.mts', () => ({ loadSystemPrompt: () => '' }));
jest.mock('../../src/lib/roomConfigPaths.mts', () => ({ readRoomConfig: () => null }));
jest.mock('../../src/memory/fileMemory.mts', () => ({ loadMemoryForPrompt: () => '' }));
jest.mock('../../src/lib/organonContext.mts', () => ({ loadOrganonPolysemeForPrompt: () => '' }));
jest.mock('../../src/lib/vocabContext.mts', () => ({ loadVocabForPrompt: () => '' }));
jest.mock('../../src/lib/todayLine.mts', () => ({ todayLine: () => '' }));
jest.mock('../../src/lib/codexRollout.mts', () => ({ moveCodexRollout: jest.fn(), codexHomePath: () => '/nonexistent' }));
jest.mock('../../src/lib/roomMcpConfig.mts', () => ({ loadRoomMcpServers: () => ({}) }));
jest.mock('../../src/lib/globalMcpConfig.mts', () => ({ loadGlobalMcpServers: () => ({}) }));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { moveCodexRollout } from '../../src/lib/codexRollout.mts';
import { processLightV2, _setCodexForTest, parseCodexMcpServerNames, buildLightV2NoWriteCodexOptions, buildNoToolsCodexOptions, askCodexNoTools, parseCodexPluginNames } from '../../src/agents/lightV2.mts';

const seen: { ctor?: any; thread?: any } = {};
class FakeCodex {
  constructor(opts: unknown) { seen.ctor = opts; }
  startThread(opts: unknown) {
    seen.thread = opts;
    return {
      id: 'thread-1',
      runStreamed: async () => {
        async function* events() {
          yield { type: 'item.completed', item: { type: 'agent_message', text: '答え' } };
          yield { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        }
        return { events: events() };
      },
    };
  }
}
beforeAll(() => _setCodexForTest(FakeCodex as never));
afterAll(() => _setCodexForTest(null));

describe('利用者の Codex 設定にある MCP の名前を読む', () => {
  it('上の段の [mcp_servers.<名前>] だけを拾い、下の段 (.env など) は拾わない。引用符つきの名前も', () => {
    const toml = [
      'model = "x"',
      '[mcp_servers.node_repl]', "command = 'a'",
      '[mcp_servers.node_repl.env]', 'X = "1"',
      '[mcp_servers."my-tool"]', 'command = "b"',
      '[projects.\'c:\app\']', 'trust_level = "trusted"',
    ].join('\n');
    expect(parseCodexMcpServerNames(toml)).toEqual(['node_repl', 'my-tool']);
  });
  it('空・設定が無いなら空', () => {
    expect(parseCodexMcpServerNames('')).toEqual([]);
  });
});

describe('書かない形の Codex の設定', () => {
  const base = () => ({ config: { mcp_servers: { tealus: { command: 'node' }, 'workspace-fs': { command: 'npx' } } }, env: { A: '1' }, apiKey: 'k' });

  it('★ シェル 2 つを切り、tealus だけ承認済みにし、利用者の設定にしかない MCP は切る', () => {
    const o = buildLightV2NoWriteCodexOptions(base() as never, ['node_repl', 'tealus']);
    expect(o.config).toEqual({
      features: { shell_tool: false, unified_exec: false },
      mcp_servers: {
        tealus: { command: 'node', default_tools_approval_mode: 'approve' },
        'workspace-fs': { command: 'npx' },   // ★ 読む道具に印があるので承認しない (書く道具は断られる)
        node_repl: { enabled: false },
      },
    });
    expect(o.env).toEqual({ A: '1' });
    expect(o.apiKey).toBe('k');
  });

  it('元の設定は変えない (写しを返す)', () => {
    const b = base();
    buildLightV2NoWriteCodexOptions(b as never, ['node_repl']);
    expect(b.config.mcp_servers).toEqual({ tealus: { command: 'node' }, 'workspace-fs': { command: 'npx' } });
  });
});

describe('processLightV2 の noWrite', () => {
  it('★ noWrite なら read-only で始め、シェルを切った設定を渡す', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true, noWrite: true });
    expect(seen.thread.sandboxMode).toBe('read-only');
    expect(seen.ctor.config.features).toEqual({ shell_tool: false, unified_exec: false });
  });
  it('渡さなければ今までどおり (danger-full-access・機能はそのまま)', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true });
    expect(seen.thread.sandboxMode).toBe('danger-full-access');
    expect(seen.ctor.config.features).toBeUndefined();
  });
});

describe('★ 12-16 ChatGPT 口座の連携 (codex_apps) を切る口 (小野さん「試験で確かめるだけ。本番はまだ」)', () => {
  it('noApps なら features.apps=false (試験の書かない形と重ねられる)', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true, noWrite: true, noApps: true });
    expect(seen.ctor.config.features).toEqual({ shell_tool: false, unified_exec: false, apps: false });
  });
  it('渡さなければ本番と同じ (apps に触らない)', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true, noWrite: true });
    expect(seen.ctor.config.features.apps).toBeUndefined();
  });
});

/**
 * ★ 12-22 タスク 170 (小野さん「3 つを切ろう」): Codex のアプリが ~/.codex/config.toml に足したプラグインのうち、
 *   computer-use・unified-computer-use・browser の 3 つを、ライトではいつも切る。
 *   features.computer_use / browser_use では cua_repl (この PC を操作する道具) は消えず、3 つをまとめて名前で切ると消えた (12-22 実測、report/cua-repl-impact-20261222.md)。
 * ★ 監査 26 周目: 切るのは利用者の config.toml にある名前だけ (アプリを入れていない機械では何も渡さない = 今までと同じ動き)。
 *   知らない名前を渡したときに Codex が落ちないかは確かめていないため
 * ★ 試験はこの機械の設定に寄らないよう、CODEX_HOME を使い捨てのフォルダに向ける
 */
describe('★ 12-22 この PC を操作する道具 (cua_repl) を出すプラグイン 3 つを切る', () => {
  const OFF = {
    'computer-use@openai-bundled': { enabled: false },
    'unified-computer-use@openai-bundled': { enabled: false },
    'browser@openai-bundled': { enabled: false },
  };
  const ALL = [
    '[plugins."browser@openai-bundled"]', 'enabled = true',
    '[plugins."presentations@openai-primary-runtime"]', 'enabled = true',
    '[plugins."unified-computer-use@openai-bundled"]', 'enabled = true',
    '[plugins."computer-use@openai-bundled"]', 'enabled = true',
  ].join('\n');
  const prevHome = process.env.CODEX_HOME;
  let home = '';
  const setConfig = (toml: string | null) => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-codex-home-'));
    if (toml !== null) fs.writeFileSync(path.join(home, 'config.toml'), toml);
    process.env.CODEX_HOME = home;
  };
  afterEach(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
    if (home) fs.rmSync(home, { recursive: true, force: true });
    home = '';
  });

  it('設定のプラグインの名前を読む (引用符つきの段だけ。下の段は拾わない)', () => {
    expect(parseCodexPluginNames(ALL + '\n[plugins."browser@openai-bundled".x]\n[mcp_servers.node_repl]')).toEqual([
      'browser@openai-bundled', 'presentations@openai-primary-runtime', 'unified-computer-use@openai-bundled', 'computer-use@openai-bundled',
    ]);
    expect(parseCodexPluginNames('')).toEqual([]);
  });

  it('★★ 本番の形 (何も渡さない) で、3 つだけを切る。ほかのプラグイン (presentations など) には触らない', async () => {
    setConfig(ALL);
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true });
    expect(seen.ctor.config.plugins).toEqual(OFF);
  });

  it('★ 試験の書かない形・口座の連携を切る形でも、3 つは切ったまま', async () => {
    setConfig(ALL);
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true, noWrite: true, noApps: true });
    expect(seen.ctor.config.plugins).toEqual(OFF);
    expect(seen.ctor.config.features).toEqual({ shell_tool: false, unified_exec: false, apps: false });
  });

  it('★ LH の道具なしの Codex (① ④) でも 3 つを切る', () => {
    setConfig(ALL);
    const o = buildNoToolsCodexOptions(['node_repl']) as { config: { plugins: unknown } };
    expect(o.config.plugins).toEqual(OFF);
  });

  it('★ 設定にある分だけ切る (2 つしか無ければ 2 つ)', async () => {
    setConfig('[plugins."computer-use@openai-bundled"]\nenabled = true\n[plugins."browser@openai-bundled"]\nenabled = true\n');
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true });
    expect(seen.ctor.config.plugins).toEqual({ 'computer-use@openai-bundled': { enabled: false }, 'browser@openai-bundled': { enabled: false } });
  });

  it('★★ アプリを入れていない機械 (設定が無い・プラグインの段が無い) では plugins を渡さない = 今までと同じ', async () => {
    setConfig(null);
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true });
    expect(seen.ctor.config.plugins).toBeUndefined();
    setConfig('model = "x"\n[mcp_servers.node_repl]\ncommand = "a"\n');
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true });
    expect(seen.ctor.config.plugins).toBeUndefined();
  });

  it('MCP (tealus など) と、口座の連携 (features.apps) の既定はこれまでどおり (本番の形では features を渡さない)', async () => {
    setConfig(ALL);
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true });
    expect(seen.ctor.config.features).toBeUndefined();
    expect(seen.ctor.config.mcp_servers).toBeDefined();
  });
});

// ★ LH 段階 0 (docs/18 §7 の 0「読む所 / 書く所」): 便のあとで agent-server 自身が Codex の会話の記録を部屋の置き場 (_codex-homes) へ移す。
//   試験の分が本番の部屋の記録に混ざらないよう、移す先を渡せるようにする (置き場は ~/.tealus/local-harness/、未決 11)
describe('借りた道具 (12-16 LH --tools-from)', () => {
  it('★ extraMcpServers を足し、部屋の道具と同じく付くまで待つ (付かないまま始めて「道具が無い」と答えない)', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true, noWrite: true,
      extraMcpServers: { 'dbhub-mysql': { command: 'npx', args: ['--config', 'x.toml'], env: { LH_DBHUB_DSN: 'd' } } } });
    expect(seen.ctor.config.mcp_servers['dbhub-mysql']).toEqual({ command: 'npx', args: ['--config', 'x.toml'], env: { LH_DBHUB_DSN: 'd' }, startup_timeout_sec: 60, required: true });
  });
  it('渡さなければ今までどおり (足さない)', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: '', suppressAutoPost: true, noWrite: true });
    expect(seen.ctor.config.mcp_servers['dbhub-mysql']).toBeUndefined();
  });
});

describe('会話の記録を移す先', () => {
  beforeEach(() => (moveCodexRollout as jest.Mock).mockClear());
  it('★ rolloutDir を渡すと、部屋の置き場ではなくそこへ移す', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: 'C:/ws/agent/room-1', suppressAutoPost: true, noWrite: true, rolloutDir: 'C:/lh/runs/1' });
    expect(moveCodexRollout).toHaveBeenCalledWith('thread-1', 'C:/lh/runs/1');
  });
  it('渡さなければ今までどおり部屋の置き場 (codexHomePath) へ', async () => {
    await processLightV2({ roomId: 'r', prompt: 'q', workspacePath: 'C:/ws/agent/room-1', suppressAutoPost: true });
    expect(moveCodexRollout).toHaveBeenCalledWith('thread-1', '/nonexistent');
  });
});

describe('★ 12-16 LH 段階 2: ① ④ の道具なしの Codex (docs/18 §7.0)', () => {
  afterEach(() => _setCodexForTest(null));
  it('MCP を 1 つも載せない (利用者の設定の MCP は enabled=false)・シェル 2 つを切る', () => {
    const o = buildNoToolsCodexOptions(['node_repl']) as { config: { mcp_servers: Record<string, unknown>; features: Record<string, boolean> } };
    expect(o.config.mcp_servers).toEqual({ node_repl: { enabled: false } });
    expect(o.config.features).toEqual({ shell_tool: false, unified_exec: false, apps: false });   // ★ 口座の連携も道具なので切る
  });
  it('read-only・Web 検索なし・決まった形 (outputSchema) で聞き、usage を返す', async () => {
    const seen: { thread?: Record<string, unknown>; turn?: Record<string, unknown> } = {};
    class FakeCodex {
      constructor(_o: unknown) {}
      startThread(t: Record<string, unknown>) {
        seen.thread = t;
        return { run: async (_p: string, turn: Record<string, unknown>) => { seen.turn = turn; return { items: [], finalResponse: '{"done":true,"missing":[]}', usage: { input_tokens: 9, cached_input_tokens: 4, output_tokens: 2, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } }; } };
      }
    }
    _setCodexForTest(FakeCodex as never);
    const r = await askCodexNoTools('p', { type: 'object' }, 1000, { workingDirectory: '/tmp/x' });
    expect(r).toEqual({ text: '{"done":true,"missing":[]}', usage: { input: 9, cached: 4, output: 2 } });
    expect(seen.thread).toMatchObject({ sandboxMode: 'read-only', webSearchEnabled: false, workingDirectory: '/tmp/x' });
    expect(seen.turn).toMatchObject({ outputSchema: { type: 'object' } });
  });
  it('時間切れは「N 秒で返らなかった」', async () => {
    class SlowCodex {
      constructor(_o: unknown) {}
      startThread() {
        return { run: (_p: string, turn: { signal: AbortSignal }) => new Promise((_res, rej) => turn.signal.addEventListener('abort', () => rej(new Error('aborted')))) };
      }
    }
    _setCodexForTest(SlowCodex as never);
    await expect(askCodexNoTools('p', {}, 30, { workingDirectory: '/tmp/x' })).rejects.toThrow(/秒で返らなかった/);
  });
});
