/**
 * #292 lightBackendLoader test
 *
 * 'v1' / 'v2' / unknown silent fallback / 絶対 path 不在 / processLight export なし / cache。
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

// jest.resetModules() 後に fresh module state (module-scope `cached` / mock call history) を
// 得るため require() で動的に再取得する。static import では resetModules の効果が出ない
// (import binding は 1 回だけ解決される) ため、light.mts の getCodex パターンと同様に
// createRequire で明示的に require を用意する。
const require = createRequire(import.meta.url);

jest.mock('../../src/lib/logger.mts', () => ({ logger: {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
} }));

type LoaderModule = typeof import('../../src/agents/lightBackendLoader.mts');
interface MockLogger {
  info: jest.Mock;
  warn: jest.Mock;
  error: jest.Mock;
  debug: jest.Mock;
}

describe('loadLightBackend (#292)', () => {
  let loader: LoaderModule;
  let logger: MockLogger;

  beforeEach(() => {
    jest.resetModules();
    // require 順序: logger → loader
    logger = (require('../../src/lib/logger.mts').logger) as MockLogger;
    loader = require('../../src/agents/lightBackendLoader.mts') as LoaderModule;
    loader.resetForTest();
  });

  test("default (= undefined) → 'v2' (config の既定と同じ。12-22 に v1 から変えた)", () => {
    const b = loader.loadLightBackend(undefined);
    expect(b.name).toBe('v2');
    expect(typeof b.processLight).toBe('function');
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("resolved alias 'v2'"));
  });

  test("'v1' alias は今までどおり v1 (API キーだけの採用者向け)", () => {
    const b = loader.loadLightBackend('v1');
    expect(b.name).toBe('v1');
  });

  // ★ 12-22 (docs/18 §8 の 12、fable 監査 28 周目): 打ち間違いで黙って外の AI に落ちていた。大文字・前後の空白は名前として読む
  test.each([['LH', 'lh'], [' lh ', 'lh'], ['V2', 'v2'], ['V1', 'v1']])("'%s' は大文字・空白を無視して '%s' と読む", (spec, name) => {
    const b = loader.loadLightBackend(spec);
    expect(b.name).toBe(name);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  test("'v2' alias → lightV2 解決、processLight が function", () => {
    const b = loader.loadLightBackend('v2');
    expect(b.name).toBe('v2');
    expect(typeof b.processLight).toBe('function');
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("resolved alias 'v2'"));
  });

  test("★ 知らない値 'v99' → 既定の 'v2' に落とし、error で記録に残す (12-22 に v1・warn から変えた)", () => {
    const b = loader.loadLightBackend('v99');
    expect(b.name).toBe('v2');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("unknown spec 'v99'"));
  });

  test('絶対 path で file 不在 → fallback to v2 (既定) + error log', () => {
    const fakePath = path.join(os.tmpdir(), `does-not-exist-${Date.now()}.js`);
    const b = loader.loadLightBackend(fakePath);
    expect(b.name).toBe('v2');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('file not found'));
  });

  test('絶対 path で processLight export なし → fallback to v2 (既定) + error log', () => {
    // tmp file に processLight 無い module 作って絶対 path 指定
    const tmpFile = path.join(os.tmpdir(), `light-no-export-${Date.now()}.js`);
    fs.writeFileSync(tmpFile, 'module.exports = { somethingElse: () => {} };');
    try {
      const b = loader.loadLightBackend(tmpFile);
      expect(b.name).toBe('v2');
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('missing processLight export'));
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  test('cache: 同 spec 2 回目は 1 回目と同 object を返す (= require 重複なし)', () => {
    const b1 = loader.loadLightBackend('v2');
    const b2 = loader.loadLightBackend('v2');
    expect(b1).toBe(b2); // ★ 同 reference (= cache hit)
  });

  test('resetForTest 後は 新 backend を解決 (= cache clear 動作確認)', () => {
    const b1 = loader.loadLightBackend('v1');
    loader.resetForTest();
    const b2 = loader.loadLightBackend('v2');
    expect(b1.name).toBe('v1');
    expect(b2.name).toBe('v2');
    expect(b1).not.toBe(b2);
  });
});
