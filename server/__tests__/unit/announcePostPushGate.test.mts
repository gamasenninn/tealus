/**
 * 改善ループ 148 (11-30 承認 4): 音声の通知は文字起こしのあとに鳴らす。文字起こしが空 (無音のトランシーバー) なら鳴らさない
 * ★ 14 日で 637 回、無音の便で通知が鳴っていた。通知は受け取った時点 (文字起こしの前) に出していた
 * ★ 文字起こしが失敗した (null)・長くかかった (上限) ときは鳴らす (通知を落とさない)
 * ★ 配信 (message:new)・AI 通知は待たない (文字起こしを待つのは通知だけ)
 */
jest.mock('../../src/services/machinePush.mts', () => ({ pushMachinePost: jest.fn(async () => {}) }));
jest.mock('../../src/services/push.mts', () => ({ sendPushToRoomMembers: jest.fn(async () => {}) }));
jest.mock('../../src/services/webhook.mts', () => ({ fireWebhooks: jest.fn() }));
jest.mock('../../src/services/linkPreview.mts', () => ({ processLinkPreviews: jest.fn(async () => {}) }));

import type { Server } from 'socket.io';
import { announcePost, type PostEffects } from '../../src/services/postEffects.mts';
import { sendPushToRoomMembers } from '../../src/services/push.mts';
import { pushMachinePost } from '../../src/services/machinePush.mts';

const io = { to: () => ({ emit: () => {} }) } as unknown as Server;
const base: Omit<PostEffects, 'push'> = {
  roomId: 'room-1', io, emit: { id: 'm1' },
  webhook: { kind: 'off', reason: 'test' }, preview: { kind: 'off', reason: 'test' },
};
const human = { kind: 'human' as const, senderId: 'u', payload: { title: 't' } };
const machine = { kind: 'machine' as const, post: { roomId: 'room-1', senderId: 'b', senderName: 'b', messageId: 'm1', body: 'b' } };
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('通知を文字起こしのあとに (pushGate)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('★ 文字起こしが空なら鳴らさない (人・機械とも)', async () => {
    await announcePost({ ...base, push: { ...human, gate: Promise.resolve('') } });
    await announcePost({ ...base, push: { ...machine, gate: Promise.resolve('') } });
    await tick();
    expect(sendPushToRoomMembers).not.toHaveBeenCalled();
    expect(pushMachinePost).not.toHaveBeenCalled();
  });

  it('★ 文字起こしに中身があれば鳴らす', async () => {
    await announcePost({ ...base, push: { ...human, gate: Promise.resolve('こんにちは') } });
    await announcePost({ ...base, push: { ...machine, gate: Promise.resolve('こんにちは') } });
    await tick();
    expect(sendPushToRoomMembers).toHaveBeenCalledTimes(1);
    expect(pushMachinePost).toHaveBeenCalledTimes(1);
  });

  it('★ 文字起こしが失敗した (null・reject) なら鳴らす (通知を落とさない)', async () => {
    await announcePost({ ...base, push: { ...human, gate: Promise.resolve(null) } });
    await announcePost({ ...base, push: { ...human, gate: Promise.reject(new Error('x')) } });
    await tick();
    expect(sendPushToRoomMembers).toHaveBeenCalledTimes(2);
  });

  it('★ 長くかかったら上限で鳴らす', async () => {
    await announcePost({ ...base, push: { ...human, gate: new Promise(() => {}), gateTimeoutMs: 10 } });
    await new Promise((r) => setTimeout(r, 30));
    expect(sendPushToRoomMembers).toHaveBeenCalledTimes(1);
  });

  it('★ 待つのは通知だけ (announcePost は文字起こしを待たずに戻る)', async () => {
    const t0 = Date.now();
    await announcePost({ ...base, push: { ...machine, gate: new Promise(() => {}), gateTimeoutMs: 200 } });
    expect(Date.now() - t0).toBeLessThan(100);
  });
});
