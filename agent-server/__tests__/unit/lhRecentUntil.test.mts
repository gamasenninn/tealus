/**
 * 12-16 LH の --until: 直近をその投稿までにする (loadRecent)。
 * ★ 区切りが見つからないときは止める (黙って新しい方を載せると、試験の部屋に並ぶ別の問いの材料を「直近」と読む)。
 * ★ 区切りを渡さない本番の便は今までどおり (新しい方から 10 件・読めなければ空で続ける)
 */
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../src/lib/logger.mts', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const getMessages = jest.fn();
jest.mock('../../src/lib/botApi.mts', () => ({ getMessages: (...a: unknown[]) => getMessages(...a), getBotUserId: () => 'bot' }));

import { loadRecent, RECENT_LIMIT } from '../../src/lib/recentContext.mts';

const list = Array.from({ length: 30 }, (_, i) => ({ id: `m${30 - i}`, type: 'text', content: `本文${30 - i}`, sender_display_name: '試験', created_at_local: '2026-12-16 11:00 (Asia/Tokyo)' }));

beforeEach(() => getMessages.mockReset());

it('区切りがあれば 100 件読み、その投稿から古い方へ載せる', async () => {
  getMessages.mockResolvedValue({ messages: list });
  const r = await loadRecent('room', 'req', 'm20');
  expect(getMessages).toHaveBeenCalledWith('room', 100);
  expect(r.count).toBe(RECENT_LIMIT);
  expect(r.block).toContain('本文20');
  expect(r.block).not.toContain('本文21');
});

it('★ 区切りが見つからなければ止める', async () => {
  getMessages.mockResolvedValue({ messages: list });
  await expect(loadRecent('room', 'req', 'nope')).rejects.toThrow(/nope/);
});

it('★ 区切りがあるときは読めなくても止める (空で続けると直近なしの別の試験になる)', async () => {
  getMessages.mockRejectedValue(new Error('502'));
  await expect(loadRecent('room', 'req', 'm20')).rejects.toThrow(/502/);
});

it('★ 依頼の投稿を渡すと、本番と同じく先頭に「★今回の依頼」として載せ、全部で 10 件にする', async () => {
  getMessages.mockResolvedValue({ messages: list });
  const req = { id: 'lh-run-1', type: 'text', content: '@アシスタント 今は自動応答だっけ', sender_display_name: 'UI試験G', created_at_local: '2026-12-16 15:00 (Asia/Tokyo)' };
  const r = await loadRecent('room', 'lh-run-1', 'm20', req);
  expect(r.count).toBe(RECENT_LIMIT);
  const lines = r.block.split('\n').filter((l) => l.startsWith('- ['));
  expect(lines[0]).toContain('★今回の依頼');
  expect(lines[0]).toContain('@アシスタント 今は自動応答だっけ');
  expect(lines[1]).toContain('本文20');
  expect(r.block).not.toContain('本文11');   // 10 件に収めるため、いちばん古い 1 件が落ちる
});

it('区切りなし (本番) は今までどおり: 10 件読み、読めなければ空で続ける', async () => {
  getMessages.mockResolvedValue({ messages: list });
  const r = await loadRecent('room', 'req');
  expect(getMessages).toHaveBeenCalledWith('room', RECENT_LIMIT);
  expect(r.block).toContain('本文30');
  getMessages.mockRejectedValue(new Error('502'));
  expect(await loadRecent('room', 'req')).toEqual({ block: '', types: null, count: 0 });
});
