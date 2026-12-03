/**
 * HEIC の写真は受け取るときに JPEG に変える (2026-12-03 小野さん「B案ですすめよう」)
 *
 * ★ 写真の部品 (sharp) は HEIC を読めず、今までは .heic をそのまま置いて配っていた。描けるのは新しい Safari だけで、
 *   Chrome・Android・古い Safari では「?」になった (採用者#2 で iCloud 経由で Mac から選んだ写真)。人には形式は関係ない
 * ★ 読むのは heic-decode (libheif)。JPEG に書くのは sharp。1 枚ずつ順に変える (重さを重ねない)。
 *   変えられなければ HeicConvertError (呼ぶ側が「JPEG・PNG で送ってください」と断る。壊れた投稿は作らない)
 * ここは読む部品を差し替えて、作りだけを見る。本物の HEIC での確かめは heicToJpegReal.test
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mockDecode = jest.fn();
jest.mock('heic-decode', () => ({ __esModule: true, default: (...a: unknown[]) => mockDecode(...a) }));

import { isHeic, convertHeicUpload, HeicConvertError } from '../../src/services/heicToJpeg.mts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tealus-heic-'));
const upload = (name: string) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'not-really-heic');
  return { path: p, filename: name, originalname: 'IMG_0001.HEIC', mimetype: 'image/heic', size: 15 };
};
const pixels = (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(200) });

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('isHeic', () => {
  it('種類 (image/heic・image/heif) か拡張子 (.heic・.heif) で見分ける', () => {
    expect(isHeic('image/heic', 'a.bin')).toBe(true);
    expect(isHeic('image/heif', 'a.bin')).toBe(true);
    expect(isHeic('application/octet-stream', 'IMG_1.HEIC')).toBe(true);
    expect(isHeic('image/jpeg', 'a.jpg')).toBe(false);
    expect(isHeic('image/avif', 'a.avif')).toBe(false);
  });
});

describe('convertHeicUpload', () => {
  it('★ JPEG にして同じフォルダに置き、元の .heic は消す。名前・種類・大きさも JPEG のものに', async () => {
    mockDecode.mockResolvedValueOnce(pixels(4, 3));
    const f = upload('1796-aaa.heic');
    const out = await convertHeicUpload(f);
    expect(out.mimetype).toBe('image/jpeg');
    expect(out.filename).toBe('1796-aaa.jpg');
    expect(out.originalname).toBe('IMG_0001.jpg');
    expect(out.path).toBe(path.join(dir, '1796-aaa.jpg'));
    const head = fs.readFileSync(out.path).subarray(0, 2);
    expect([...head]).toEqual([0xff, 0xd8]);              // JPEG の頭
    expect(out.size).toBe(fs.statSync(out.path).size);
    expect(fs.existsSync(f.path)).toBe(false);
  });

  it('★ 読めなければ HeicConvertError。元のファイルは消す (壊れた投稿を作らない)', async () => {
    mockDecode.mockRejectedValueOnce(new Error('unsupported'));
    const f = upload('1796-bbb.heic');
    await expect(convertHeicUpload(f)).rejects.toBeInstanceOf(HeicConvertError);
    expect(fs.existsSync(f.path)).toBe(false);
    expect(fs.existsSync(path.join(dir, '1796-bbb.jpg'))).toBe(false);
  });

  it('★ 1 枚ずつ順に変える (同時に 2 枚を読まない)', async () => {
    let active = 0, maxActive = 0;
    mockDecode.mockImplementation(async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return pixels(2, 2);
    });
    await Promise.all([convertHeicUpload(upload('c1.heic')), convertHeicUpload(upload('c2.heic')), convertHeicUpload(upload('c3.heic'))]);
    expect(maxActive).toBe(1);
    mockDecode.mockReset();
  });
});
