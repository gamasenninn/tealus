/**
 * LINE の便が投稿で失敗したら、あとで流し直せるようにファイルに 1 行残す (2026-12-03 見直し A-3)
 * ★ LINE には先に 200 を返す (返さないと LINE が webhook を止める) ので、LINE は再送しない。
 *   12-03 は RLS で断られ、記録 1 行だけで便が消えた (写真は保存済みだったので手で投稿し直した)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mockPostText = jest.fn();
const mockPostImages = jest.fn();
jest.mock('../../src/services/lineMessageBridge.mts', () => ({
  postTextToTealus: (...a: unknown[]) => mockPostText(...a),
  postImageToTealus: jest.fn(),
  postImagesToTealus: (...a: unknown[]) => mockPostImages(...a),
  postVoiceToTealus: jest.fn(),
  postFileToTealus: jest.fn(),
  postVideoToTealus: jest.fn(),
  postLocationToTealus: jest.fn(),
}));
jest.mock('../../src/services/lineBridge.mts', () => ({
  fetchLineContent: jest.fn(async () => ({ buffer: Buffer.from('x'), mimeType: 'image/jpeg' })),
  fetchLineStickerImage: jest.fn(),
  saveLineContentToFile: jest.fn(async () => ({ filePath: '/m/line-images/a.jpg', relativePath: 'line-images/a.jpg', fileName: 'a.jpg', fileSize: 1, mimeType: 'image/jpeg' })),
}));
jest.mock('../../src/db/pool.mts', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../../src/services/lineMessageLinks.mts', () => ({
  recordLineMessageLinks: jest.fn(async () => undefined),
  findLinkedMessageId: jest.fn(async () => null),
}));

import { dispatchEvent, flushLineImageSets } from '../../src/routes/line.mts';

const dir = path.join(os.tmpdir(), `tealus-test-line-failed-${process.pid}`);
const cfg = { groupToRoomMap: { G1: 'room-1' }, botUserId: 'bot-1', skipCatalog: true, mediaRoot: '/m', channelToken: 't',
  sender: { id: 'bot-1', display_name: 'LINE Bridge', avatar_url: null } };
const read = () => fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));

describe('LINE の便の失敗をファイルに残す', () => {
  beforeEach(() => { fs.rmSync(dir, { recursive: true, force: true }); process.env.LINE_FAILED_DIR = dir; });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('★ 文の投稿が失敗したら、event をそのまま 1 行残す (例外は今までどおり呼ぶ側へ)', async () => {
    mockPostText.mockRejectedValueOnce(new Error('row-level security'));
    const event = { type: 'message', source: { type: 'group', groupId: 'G1' }, message: { id: 'L1', type: 'text', text: 'こんにちは' } };
    await expect(dispatchEvent(event, { config: cfg })).rejects.toThrow('row-level security');
    const rows = read();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'event', error: expect.stringContaining('row-level security'), event: { message: { id: 'L1' } } });
  });

  it('★ 写真の束の投稿が失敗したら、保存済みのファイルの道と部屋を 1 行残す (あとで流し直せる)', async () => {
    mockPostImages.mockRejectedValueOnce(new Error('row-level security'));
    for (const index of [1, 2]) {
      await dispatchEvent({ type: 'message', source: { type: 'group', groupId: 'G1' },
        message: { id: `I${index}`, type: 'image', imageSet: { id: 'SET1', index, total: 2 } } }, { config: cfg });
    }
    await flushLineImageSets();
    await new Promise((r) => setTimeout(r, 50));
    const rows = read().filter((r) => r.kind === 'image-set');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ roomId: 'room-1', images: [{ relativePath: 'line-images/a.jpg', lineMessageId: 'I1' }, { lineMessageId: 'I2' }] });
  });
});
