/**
 * 選んだ送り主の投稿が届いたら、アシスタントの返事と同じ読み上げに回す (2026-12-09、docs/07 §3.4)
 */
jest.mock('../../src/lib/logger.mts', () => ({ logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/webhook/dispatcher.mts', () => ({ dispatch: jest.fn(async () => {}) }));
jest.mock('../../src/lib/botApi.mts', () => ({ getRooms: jest.fn(async () => ({ rooms: [] })), pushStatus: jest.fn(async () => ({})) }));
jest.mock('../../src/lib/initGate.mts', () => ({
  kickInitRetry: jest.fn(), whenAgentReady: jest.fn(async () => true), isAgentReady: () => true, isInitInProgress: () => false,
}));
const mockSpeak = jest.fn();
jest.mock('../../src/lib/ttsSpeak.mts', () => ({ speakMessage: (...a: unknown[]) => mockSpeak(...a) }));
let mockSettings: unknown = null;
jest.mock('../../src/lib/ttsRoom.mts', () => ({ readRoomTtsSettings: () => mockSettings }));

import { dispatch } from '../../src/webhook/dispatcher.mts';
import { handleWebhook, registerBotUserId } from '../../src/webhook/handler.mts';
import type { WebhookPayload } from '../../src/types.mts';

const payload = (over: Record<string, unknown> = {}, roomId = 'r1') => ({
  event: 'message.created',
  message: { id: 'm1', content: '@cc-support 直しました', type: 'text', sender: { id: 'u-cc', display_name: '班' }, created_at: '2026-12-09T00:00:00Z', ...over },
  room: { id: roomId, name: '部屋' },
}) as unknown as WebhookPayload;

describe('message.created: 選んだ送り主の投稿を読み上げる', () => {
  beforeAll(() => { registerBotUserId('bot-1', 'アシスタント', [{ id: 'r1' }]); });
  beforeEach(() => { jest.clearAllMocks(); mockSettings = null; });

  test('★★ 選んだ送り主の投稿は、部屋と本文 (先頭の宛先を除く) と書いた人を読み上げに渡す。AI への振り分けも今までどおり', async () => {
    // ★ 書いた人を渡すのは、本人の端末では自分の投稿を読まないため (2026-12-12 改善ループのフォーム 7 番 A)
    mockSettings = { tts_read_senders: ['u-cc'] };
    await handleWebhook(payload());
    expect(mockSpeak).toHaveBeenCalledWith('r1', '直しました', 'u-cc');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  test('★★ 設定が無ければ読み上げない (今までどおり)', async () => {
    await handleWebhook(payload());
    expect(mockSpeak).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  test('★ アシスタントがいない部屋では読み上げない', async () => {
    mockSettings = { tts_read_senders: ['u-cc'] };
    await handleWebhook(payload({}, 'r-other'));
    expect(mockSpeak).not.toHaveBeenCalled();
  });

  test('★ 読み上げが投げても、AI への振り分けは止まらない', async () => {
    mockSettings = { tts_read_senders: ['u-cc'] };
    mockSpeak.mockImplementation(() => { throw new Error('boom'); });
    await handleWebhook(payload());
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
