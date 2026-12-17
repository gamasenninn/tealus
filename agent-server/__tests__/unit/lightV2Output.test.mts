/**
 * LH 段階 0 (docs/18 §7 の 0) — v2 が自分で部屋に出すもの (途中表示・答え・「応答が取得できませんでした」・失敗の知らせ・
 * 認証切れの知らせ) を「出口」経由にそらせること。
 * ★ 出口を渡さなければ今までどおり部屋 (botApi) へ出す = 本番の動きは変えない。
 * ★ 試験の CLI は出口を渡して、部屋に何も出さずに受け取る (試験で本物の部屋に書かない、§4.7)。
 */
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../src/lib/botApi.mts', () => ({
  pushStatus: jest.fn(async () => {}),
  pushMessage: jest.fn(async () => {}),
  sendMessage: jest.fn(async () => {}),
  clearStatus: jest.fn(async () => {}),
}));
jest.mock('../../src/lib/systemPrompt.mts', () => ({ loadSystemPrompt: () => '<<SYS>>' }));
jest.mock('../../src/lib/roomConfigPaths.mts', () => ({ readRoomConfig: () => null }));
jest.mock('../../src/memory/fileMemory.mts', () => ({ loadMemoryForPrompt: () => '' }));
jest.mock('../../src/lib/organonContext.mts', () => ({ loadOrganonPolysemeForPrompt: () => '' }));
jest.mock('../../src/lib/vocabContext.mts', () => ({ loadVocabForPrompt: () => '' }));
jest.mock('../../src/lib/todayLine.mts', () => ({ todayLine: () => '' }));
jest.mock('../../src/lib/codexRollout.mts', () => ({ moveCodexRollout: jest.fn(), codexHomePath: () => '/nonexistent' }));
jest.mock('../../src/lib/roomMcpConfig.mts', () => ({ loadRoomMcpServers: () => ({}) }));
jest.mock('../../src/lib/globalMcpConfig.mts', () => ({ loadGlobalMcpServers: () => ({}) }));

import * as botApi from '../../src/lib/botApi.mts';
import { processLightV2, _setCodexForTest } from '../../src/agents/lightV2.mts';

let behave: 'answer' | 'empty' | 'throw' | 'tools' = 'answer';
class FakeCodex {
  startThread() {
    return {
      id: null,
      runStreamed: async () => {
        if (behave === 'throw') throw new Error('boom: 試験の失敗');
        async function* events() {
          if (behave === 'tools') {
            yield { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'tealus', tool: 'get_messages', status: 'completed', result: { content: [{ type: 'text', text: '[]' }] } } };
            yield { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'tealus', tool: 'get_message_media', status: 'completed', result: { content: [{ type: 'text', text: 'エラー: 見つかりません' }] } } };
            yield { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'dbhub', tool: 'execute_sql', status: 'failed', error: { message: 'x' } } };
            yield { type: 'item.completed', item: { type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: 1, status: 'failed' } };
            yield { type: 'item.completed', item: { type: 'command_execution', command: 'pwd', aggregated_output: '', exit_code: 0, status: 'completed' } };
            yield { type: 'item.completed', item: { type: 'web_search', id: 'w', query: 'q' } };
          }
          if (behave === 'answer' || behave === 'tools') yield { type: 'item.completed', item: { type: 'agent_message', text: '答え' } };
          yield { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        }
        return { events: events() };
      },
    };
  }
}
beforeAll(() => _setCodexForTest(FakeCodex as never));
afterAll(() => _setCodexForTest(null));
beforeEach(() => { jest.clearAllMocks(); behave = 'answer'; });

const sink = () => {
  const got: { status: [string, string, string?][]; messages: [string, string][] } = { status: [], messages: [] };
  return {
    got,
    output: {
      pushStatus: async (roomId: string, status: string, message?: string) => { got.status.push([roomId, status, message]); },
      pushMessage: async (roomId: string, content: string) => { got.messages.push([roomId, content]); },
    },
  };
};
const noRoomPosts = () => {
  expect(botApi.pushStatus).not.toHaveBeenCalled();
  expect(botApi.pushMessage).not.toHaveBeenCalled();
};

describe('LH 段階 0: v2 が部屋に出すものを出口へそらす', () => {
  it('★ 出口を渡すと、答えと途中表示は出口へ行き、部屋には何も出ない', async () => {
    const { got, output } = sink();
    const r = await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '', output });
    expect(r).toBe('答え');
    expect(got.messages).toEqual([['room-1', '答え']]);
    expect(got.status.map((s) => s[1])).toEqual(expect.arrayContaining(['thinking', 'idle']));
    noRoomPosts();
  });

  it('★ 答えが空のときの「応答が取得できませんでした」も出口へ', async () => {
    behave = 'empty';
    const { got, output } = sink();
    await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '', output });
    expect(got.messages).toEqual([['room-1', '応答が取得できませんでした。再度お試しください。']]);
    noRoomPosts();
  });

  it('★ 失敗の知らせも出口へ', async () => {
    behave = 'throw';
    const { got, output } = sink();
    await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '', output });
    expect(got.messages).toHaveLength(1);
    expect(got.messages[0][1]).toMatch(/boom/);
    noRoomPosts();
  });

  it('出口を渡さなければ今までどおり部屋へ出す (本番の動きは変えない)', async () => {
    await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '' });
    expect(botApi.pushMessage).toHaveBeenCalledWith('room-1', '答え');
    expect(botApi.pushStatus).toHaveBeenCalledWith('room-1', 'thinking', '考え中...');
  });
});

describe('★ 12-17 docs/18 §7.0.1 の 2: 道具の名前と成否をハーネスへ渡す口 (onToolResult)', () => {
  it('★ 道具が終わるたびに 名前と成否が渡る (本文のエラー・失敗の印・シェルの終了コードも失敗に数える)', async () => {
    behave = 'tools';
    const { output } = sink();
    const tools: unknown[] = [];
    const r = await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '', output: { ...output, onToolResult: (t) => { tools.push(t); } } });
    expect(r).toBe('答え');
    expect(tools).toEqual([
      { kind: 'mcp', name: 'tealus.get_messages', ok: true },
      { kind: 'mcp', name: 'tealus.get_message_media', ok: false },
      { kind: 'mcp', name: 'dbhub.execute_sql', ok: false },
      { kind: 'command', name: 'ls', ok: false },
      { kind: 'command', name: 'pwd', ok: true },
      { kind: 'web_search', name: 'web_search', ok: true },
    ]);
    noRoomPosts();
  });

  it('口を渡さなくても動きは同じ (本番は渡さない)', async () => {
    behave = 'tools';
    const { got, output } = sink();
    const r = await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '', output });
    expect(r).toBe('答え');
    expect(got.messages).toEqual([['room-1', '答え']]);
  });

  it('★ 口が投げても便は止まらない', async () => {
    behave = 'tools';
    const { got, output } = sink();
    const r = await processLightV2({ roomId: 'room-1', prompt: 'q', workspacePath: '', output: { ...output, onToolResult: () => { throw new Error('口の故障'); } } });
    expect(r).toBe('答え');
    expect(got.messages).toEqual([['room-1', '答え']]);
  });
});
