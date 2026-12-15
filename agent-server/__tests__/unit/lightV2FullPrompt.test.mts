/**
 * LH 段階 0 (docs/18 §7) — v2 が Codex に渡す前置き全文 (`fullPrompt`) の特性化テスト。
 *
 * ★ これは「良い設計を守るテスト」ではない。**今の v2 の前置きを 1 字も動かさないための防壁** (docs/18 §2 の 3)。
 *   段階 0 で v2 の組み立てを `processLightV2` の中から取り出す前に、今の出力を固定する。
 *   取り出したあとも、このテストが 1 字も変えずに通ること。
 * ★★ 部品の中身 (決まりの指示・記憶・organon・語彙・今日の行) は mock で固定する。測りたいのは**並べ方**。
 *   中身は各部品のテストが見る (promptAssembly.test.mts と同じ考え)。
 * ★★★ 期待値は verbatim で書く。テンプレートから組み立て直すと同じ式を 2 回書くことになり、検算にならない。
 */
jest.mock('dotenv', () => ({ config: jest.fn() }));

const captured: string[] = [];
jest.mock('../../src/lib/botApi.mts', () => ({
  pushStatus: jest.fn(async () => {}),
  sendMessage: jest.fn(async () => {}),
  clearStatus: jest.fn(async () => {}),
}));
jest.mock('../../src/lib/systemPrompt.mts', () => ({ loadSystemPrompt: () => '<<SYS>>' }));
jest.mock('../../src/lib/roomConfigPaths.mts', () => ({
  readRoomConfig: (_w: string, name: string) => (name === 'light_prompt.md' ? '  <<ROOM>>\n' : null),
}));
jest.mock('../../src/memory/fileMemory.mts', () => ({ loadMemoryForPrompt: () => '<<MEM>>' }));
jest.mock('../../src/lib/organonContext.mts', () => ({ loadOrganonPolysemeForPrompt: () => '<<ORG>>' }));
jest.mock('../../src/lib/vocabContext.mts', () => ({ loadVocabForPrompt: () => '<<VOC>>' }));
jest.mock('../../src/lib/todayLine.mts', () => ({ todayLine: () => '<<TODAY>>' }));
jest.mock('../../src/lib/codexRollout.mts', () => ({ moveCodexRollout: jest.fn(), codexHomePath: () => '/nonexistent' }));
jest.mock('../../src/lib/roomMcpConfig.mts', () => ({ loadRoomMcpServers: () => ({}) }));
jest.mock('../../src/lib/globalMcpConfig.mts', () => ({ loadGlobalMcpServers: () => ({}) }));

import { processLightV2, buildLightV2FullPrompt, _setCodexForTest } from '../../src/agents/lightV2.mts';

// ★ codex-sdk は動的 import で Jest の mock が届かないので、テスト専用の口で差し替える。Codex に渡す直前の文を受け取る
class FakeCodex {
  startThread() {
    return {
      id: null,
      runStreamed: async (p: string) => {
        captured.push(p);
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

const WS = 'C:\\ws\\agent\\room-1';
const run = async (args: { knowledge?: boolean; dbKnowledge?: boolean; workspacePath: string }) => {
  captured.length = 0;
  await processLightV2({ roomId: 'room-1', prompt: '<<PROMPT>>', suppressAutoPost: true, ...args });
  expect(captured).toHaveLength(1);
  return captured[0];
};

describe('LH 段階 0: v2 の前置き全文 (fullPrompt) を固定する', () => {
  it('言葉の表を全部載せる (既定: knowledge・dbKnowledge とも載せる)', async () => {
    expect(await run({ workspacePath: WS })).toBe(
      '<<SYS>>\n\n## ルーム固有の指示\n<<ROOM>>\n\n## 記憶\n<<MEM>><<ORG>><<VOC>>\n\n## ワークスペース\nファイル操作ツールを使う際は、以下のパスを使ってください:\nC:/ws/agent/room-1\n\n## 今日\n<<TODAY>>\n\n---\n\nユーザーの質問: <<PROMPT>>',
    );
  });

  it('DB の話でないとき (dbKnowledge: false) は organon を載せず、語彙は載せる', async () => {
    expect(await run({ workspacePath: WS, dbKnowledge: false })).toBe(
      '<<SYS>>\n\n## ルーム固有の指示\n<<ROOM>>\n\n## 記憶\n<<MEM>><<VOC>>\n\n## ワークスペース\nファイル操作ツールを使う際は、以下のパスを使ってください:\nC:/ws/agent/room-1\n\n## 今日\n<<TODAY>>\n\n---\n\nユーザーの質問: <<PROMPT>>',
    );
  });

  it('言葉の表を載せないとき (knowledge: false) は organon も語彙も載せない', async () => {
    expect(await run({ workspacePath: WS, knowledge: false })).toBe(
      '<<SYS>>\n\n## ルーム固有の指示\n<<ROOM>>\n\n## 記憶\n<<MEM>>\n\n## ワークスペース\nファイル操作ツールを使う際は、以下のパスを使ってください:\nC:/ws/agent/room-1\n\n## 今日\n<<TODAY>>\n\n---\n\nユーザーの質問: <<PROMPT>>',
    );
  });

  it('★ 取り出した組み立て (buildLightV2FullPrompt) は、processLightV2 が Codex に渡す文と同じ (CLI が同じ前置きを作れる)', async () => {
    for (const args of [{ workspacePath: WS }, { workspacePath: WS, dbKnowledge: false }, { workspacePath: WS, knowledge: false }, { workspacePath: '' }]) {
      expect(buildLightV2FullPrompt({ prompt: '<<PROMPT>>', ...args })).toBe(await run(args));
    }
  });

  it('作業場所が空のときは部屋の指示とワークスペースの節が無い (記憶は読み手に任せる)', async () => {
    expect(await run({ workspacePath: '' })).toBe(
      '<<SYS>>\n\n## 記憶\n<<MEM>><<ORG>><<VOC>>\n\n## 今日\n<<TODAY>>\n\n---\n\nユーザーの質問: <<PROMPT>>',
    );
  });
});
