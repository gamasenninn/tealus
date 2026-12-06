/**
 * 改善ループ 9 回目の F — 部屋の mcp_config.json に `tealus` を書くと、#606 の待ちの指定 (required) が黙って消えていた。
 *
 * ★ 手順 3 (部屋の MCP) が Object.assign で上書きしていた。手順 4 (共通の MCP) は「既にあれば足さない」で守っていたのに、手順 3 は守っていなかった
 * ★ tealus の道具は本体班が組み立てる (中継の向け先・機械の資格・待ちの指定)。部屋の設定では置き換えさせない
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TEALUS_BOT_ID = process.env.TEALUS_BOT_ID || 'test-bot';
process.env.TEALUS_BOT_PASS = process.env.TEALUS_BOT_PASS || 'test-pass';
jest.mock('../../src/lib/logger.mts', () => ({ logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } }));
// ★ env を決めてから読む (config は読み込み時に env を確定する)
const { buildLightV2McpConfig } = require('../../src/agents/lightV2.mts') as {
  buildLightV2McpConfig: (ws: string | undefined) => Record<string, unknown>;
};
const { logger } = require('../../src/lib/logger.mts') as { logger: { warn: jest.Mock } };
const { roomConfigPath } = require('../../src/lib/roomConfigPaths.mts') as typeof import('../../src/lib/roomConfigPaths.mts');

// ★ G-1 ルームの mcp_config.json は workspace の外 (_room-configs)。workspace は <ROOT>/<agentId>/<roomId> の 2 階層
let root: string;
let ws: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-mcp-'));
  ws = path.join(root, 'agent-1', 'room-1');
  fs.mkdirSync(ws, { recursive: true });
  (logger.warn as jest.Mock).mockClear();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function writeRoomMcp(servers: Record<string, unknown>): void {
  const p = roomConfigPath(ws, 'mcp_config.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ mcpServers: servers }));
}

test('部屋の設定に tealus があっても、本体班の tealus (required・待ち 60 秒) のまま', () => {
  writeRoomMcp({ tealus: { command: 'node', args: ['other.js'], env: {} } });
  const cfg = buildLightV2McpConfig(ws) as Record<string, { command: string; required?: boolean; startup_timeout_sec?: number }>;
  expect(cfg.tealus.command).toBe('npx');
  expect(cfg.tealus.required).toBe(true);
  expect(cfg.tealus.startup_timeout_sec).toBe(60);
});

test('置き換えを断ったことは記録に残す (黙って捨てない)', () => {
  writeRoomMcp({ tealus: { command: 'node', args: [], env: {} } });
  buildLightV2McpConfig(ws);
  const lines = (logger.warn as jest.Mock).mock.calls.map((c) => String(c[0]));
  expect(lines.some((l) => l.includes('tealus') && l.includes('mcp_config.json'))).toBe(true);
});

test('部屋の設定のほかの道具は、今までどおり足される', () => {
  writeRoomMcp({ 'dbhub-mysql': { command: 'npx', args: ['-y', 'dbhub'], env: {} } });
  const cfg = buildLightV2McpConfig(ws);
  expect(cfg['dbhub-mysql']).toBeDefined();
  expect(cfg.tealus).toBeDefined();
});

// ★ 2026-12-04 監査 1 — 12-01 17:00 の社内DB検索で、部屋に足した dbhub-mysql が付かないまま始まり「利用できない」で終わった。
//   npx の手元の写しが無く、その依頼の最中に初めて取り込まれていた (写しの日付が 12-01 17:00)。
//   待つ指定 (required + 60 秒) は tealus にしか無く、ほかの道具は codex の既定 (待たずに始める・起動 10 秒) だった
type Def = { command: string; required?: boolean; startup_timeout_sec?: number };

test('★ 部屋に足した道具も、付くまで待ってから始める (required・待ち 60 秒)', () => {
  writeRoomMcp({ 'dbhub-mysql': { command: 'npx', args: ['-y', 'dbhub'], env: {} } });
  const cfg = buildLightV2McpConfig(ws) as Record<string, Def>;
  expect(cfg['dbhub-mysql'].required).toBe(true);
  expect(cfg['dbhub-mysql'].startup_timeout_sec).toBe(60);
});

test('部屋の設定で required: false・待ちの秒数を書いてあれば、それを使う (無くても困らない道具は待たせない)', () => {
  writeRoomMcp({ extra: { command: 'npx', args: ['-y', 'x'], env: {}, required: false, startup_timeout_sec: 20 } });
  const cfg = buildLightV2McpConfig(ws) as Record<string, Def>;
  expect(cfg.extra.required).toBe(false);
  expect(cfg.extra.startup_timeout_sec).toBe(20);
});

test('作業場所のファイルの道具 (workspace-fs) は起動の待ちだけ延ばす (付かなくても、ほかの依頼は止めない)', () => {
  const cfg = buildLightV2McpConfig(ws) as Record<string, Def>;
  expect(cfg['workspace-fs'].startup_timeout_sec).toBe(60);
  expect(cfg['workspace-fs'].required).toBeUndefined();
});

// ★ 2026-12-04 監査 7 (小野さん「これはつくりたい」) — 作ったファイル (Excel・PDF・グラフの画像) を部屋に渡す。
//   tealus-mcp の send_file は、添付してよいフォルダ (TEALUS_FILE_ROOT) を渡したときだけ出る。
//   渡すのは「その部屋の作業場所」だけ (ほかの部屋の作業場所・この機械のほかの場所は添付できない)
const { runAsRequester } = require('../../src/lib/requesterContext.mts') as typeof import('../../src/lib/requesterContext.mts');

test('★ 人に頼まれた便では、tealus の道具にその部屋の作業場所を「添付してよいフォルダ」として渡す (send_file が出る)', () => {
  const cfg = runAsRequester('11111111-1111-4111-8111-111111111111', () => buildLightV2McpConfig(ws)) as Record<string, { env: Record<string, string> }>;
  expect(path.resolve(cfg.tealus.env.TEALUS_FILE_ROOT)).toBe(path.resolve(ws));
});

test('★ 12-05: 依頼した人が分からない便 (古い本体・印の無い便) では渡さない (その便は送り先が頼んだ人の部屋に絞られないため。トリガーの便は「トリガー」の口座が頼んだ人なので渡せる = 12-06 の判断)', () => {
  const cfg = buildLightV2McpConfig(ws) as Record<string, { env: Record<string, string> }>;
  expect(cfg.tealus.env.TEALUS_FILE_ROOT).toBeUndefined();
});

test('作業場所が無い依頼では、添付してよいフォルダを渡さない (send_file は出ない)', () => {
  const cfg = buildLightV2McpConfig(undefined) as Record<string, { env: Record<string, string> }>;
  expect(cfg.tealus.env.TEALUS_FILE_ROOT).toBeUndefined();
});
