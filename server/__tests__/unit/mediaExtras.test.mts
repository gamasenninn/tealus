/**
 * 添付の寸法とサムネイル (リファクタリングループ 3、11-30)。4 か所の写しを 1 つにした
 */
const mockMetadata = jest.fn();
jest.mock('sharp', () => ({ __esModule: true, default: jest.fn(() => ({ metadata: mockMetadata })) }));
const mockThumb = jest.fn();
jest.mock('../../src/services/thumbnail.mts', () => ({ generateThumbnail: (...a: unknown[]) => mockThumb(...a) }));

import { mediaExtras } from '../../src/services/mediaExtras.mts';
import { logger } from '../../src/utils/logger.mts';

let warn: jest.SpyInstance;
// logger は全体の差し替え (テスト用) を使い、警告だけ見張る (ファイルごとに差し替えない。logIsolationGuard)
beforeEach(() => {
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  mockMetadata.mockReset().mockResolvedValue({ width: 640, height: 480 });
  mockThumb.mockReset().mockResolvedValue('thumbnails/a_thumb.jpg');
});

describe('mediaExtras', () => {
  test('画像は寸法とサムネイル', async () => {
    expect(await mediaExtras('/m/a.jpg', 'image/jpeg')).toEqual({ width: 640, height: 480, thumbnailPath: 'thumbnails/a_thumb.jpg' });
    expect(mockThumb).toHaveBeenCalledWith('/m/a.jpg', 'image/jpeg');
  });

  test('動画は寸法を読まずサムネイルだけ・その他はサムネイルも null (generateThumbnail が決める)', async () => {
    expect(await mediaExtras('/m/a.mp4', 'video/mp4')).toEqual({ width: null, height: null, thumbnailPath: 'thumbnails/a_thumb.jpg' });
    expect(mockMetadata).not.toHaveBeenCalled();
    mockThumb.mockResolvedValue(null);
    expect(await mediaExtras('/m/a.pdf', 'application/pdf')).toEqual({ width: null, height: null, thumbnailPath: null });
  });

  test('寸法を読めなくても止めない (警告を残して null)', async () => {
    mockMetadata.mockRejectedValue(new Error('broken'));
    expect(await mediaExtras('/m/a.png', 'image/png', { tag: '[t]' })).toEqual({ width: null, height: null, thumbnailPath: 'thumbnails/a_thumb.jpg' });
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[t\] 画像の寸法を読めません/);
  });

  test('サムネイルが投げても止めない', async () => {
    mockThumb.mockRejectedValue(new Error('sharp failed'));
    expect((await mediaExtras('/m/a.png', 'image/png')).thumbnailPath).toBeNull();
  });

  test('0 は寸法なし (null) に揃える', async () => {
    mockMetadata.mockResolvedValue({ width: 0, height: undefined });
    expect(await mediaExtras('/m/a.png', 'image/png')).toMatchObject({ width: null, height: null });
  });

  test('isImage: 種類の名乗りが画像でなくても画像として扱う (LINE)', async () => {
    expect(await mediaExtras('/m/a.jpg', 'application/octet-stream', { isImage: true })).toEqual({ width: 640, height: 480, thumbnailPath: 'thumbnails/a_thumb.jpg' });
    expect(mockThumb).toHaveBeenCalledWith('/m/a.jpg', 'image/unknown');
  });
});

afterEach(() => { warn.mockRestore(); });
