/**
 * 機械の投稿の通知が失敗したとき、記録に 1 行残す (2026-12-03 見直し A-4)
 * ★ 以前は .catch(() => {}) で、RLS や列の変更で断られても 1 行も残らなかった (人の投稿の通知は postEffects で warn している)
 */
const mockQuery = jest.fn();
jest.mock('../../src/db/pool.mts', () => ({ pool: { query: (...a: unknown[]) => mockQuery(...a) } }));
const mockPush = jest.fn();
jest.mock('../../src/services/push.mts', () => ({ sendPushToRoomMembers: (...a: unknown[]) => mockPush(...a) }));

import { pushMachinePost } from '../../src/services/machinePush.mts';
import { logger } from '../../src/utils/logger.mts';

describe('機械の投稿の通知の失敗', () => {
  it('★ 送るのに失敗したら warn を 1 行残す (投稿は止めない)', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    mockQuery.mockResolvedValue({ rows: [{ push_machine_posts: true, type: 'group' }] });
    mockPush.mockRejectedValue(new Error('row-level security'));
    await pushMachinePost({ roomId: 'r1', senderId: 's1', senderName: '機械', messageId: 'm1', body: 'x' });
    await new Promise((r) => setImmediate(r));
    expect(warn.mock.calls.some((c) => String(c[0]).includes('row-level security'))).toBe(true);
    warn.mockRestore();
  });
});
