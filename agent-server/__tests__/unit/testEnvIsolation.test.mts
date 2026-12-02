/**
 * テストは本番の agent-server/.env を読まない (構造的なレビュー 2-3、2026-12-02)
 *
 * ★ 本体は #468 (2026-09-28) で「テスト中は .env を読まない」にしたが、agent-server だけ 1 段古く、
 *   config.mts が無条件に dotenv.config() を呼んでいた。jest.setup.js が DB・受け箱・CC_INTAKE の 3 つを先に
 *   決めて逃げていたが、それ以外 (外部 API の鍵・本番の DB の口座など 30 項目余り) はテストから見えていた
 * ★ CI には本番の .env が無く、その状態で全テストが通る = テストはこれらを必要としていない
 * ★ 本番の .env が無い機械 (CI) では最初から通る。手元でだけ意味を持つ
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import '../../src/config.mts';

const prodEnvPath = path.join(import.meta.dirname, '../../.env');
const prod = fs.existsSync(prodEnvPath) ? dotenv.parse(fs.readFileSync(prodEnvPath)) : {};

describe('テストは本番の agent-server/.env を読まない', () => {
  it('★ 本番の .env の値は、テストから見えない', () => {
    // jest.setup.js が自分で決める項目は、本番と同じ値になりうるので外す
    const SET_BY_SETUP = new Set(['DATABASE_URL', 'AGENT_DEEP_AVAILABLE_OVERRIDE', 'JWT_SECRET', 'OPENAI_API_KEY']);
    const leaked = Object.keys(prod)
      .filter((k) => !SET_BY_SETUP.has(k))
      .filter((k) => prod[k] !== '' && process.env[k] === prod[k]);
    expect(leaked).toEqual([]);
  });
});
