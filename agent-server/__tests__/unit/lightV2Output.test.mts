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

let behave: 'answer' | 'empty' | 'throw' = 'answer';
class FakeCodex {
  startThread() {
    return {
      id: null,
      runStreamed: async () => {
        if (behave === 'throw') throw new Error('boom: 試験の失敗');
        async function* events() {
          if (behave === 'answer') yield { type: 'item.completed', item: { type: 'agent_message', text: '答え' } };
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
