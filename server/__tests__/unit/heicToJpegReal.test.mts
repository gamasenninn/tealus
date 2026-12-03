/**
 * 本物の iPhone の HEIC で JPEG に変える (2026-12-03 小野さんの iPhone 12 で撮った 1 枚、見本に入れる許可あり)
 *
 * ★ 見本 (fixtures/iphone.heic) は位置情報 (GPS) の値を 0 で消してある。repo は公開なので、HEIC の見本を
 *   差し替えるときも位置情報を消してから入れること
 * ★ 重さの実測 (12-03、本番の PC、3024×4032): 読む 約 0.7 秒 + JPEG に書く 約 0.09 秒。メモリは一時的に 約 280MB 増える。
 *   小さく圧縮する方式 (mozjpeg) は書くのが 約 1.5 秒で、得は 1MB ほど → 普通の圧縮にした (小野さん「いいよ」)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { convertHeicUpload } from '../../src/services/heicToJpeg.mts';

const FIXTURE = path.join(import.meta.dirname, '../fixtures/iphone.heic');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tealus-heic-real-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('本物の HEIC', () => {
  it('★ iPhone の HEIC が、同じ大きさ・縦向きの JPEG になる', async () => {
    const p = path.join(dir, '1796-real.heic');
    fs.copyFileSync(FIXTURE, p);
    const out = await convertHeicUpload({ path: p, filename: '1796-real.heic', originalname: 'IMG_0015.HEIC', mimetype: 'image/heic', size: fs.statSync(p).size });
    const meta = await sharp(out.path).metadata();
    expect(meta.format).toBe('jpeg');
    expect([meta.width, meta.height]).toEqual([3024, 4032]);
    expect(fs.existsSync(p)).toBe(false);
  }, 30000);

  it('★ JPEG は普通の圧縮で書く (小さく圧縮する方式は 1 枚 1.5 秒かかるので使わない)', async () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../../src/services/heicToJpeg.mts'), 'utf8');
    expect(src).not.toMatch(/mozjpeg:\s*true/);
  });
});
