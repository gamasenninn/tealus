/**
 * 整形段の後ろで、organon の「聞き違い」だけを機械で直す (docs/15 §3.5)。
 * raw_text は変えず、formatted_text だけ。既定 OFF。★ 語は作りもの
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const create = jest.fn();
jest.mock('openai', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({ chat: { completions: { create: (...a: unknown[]) => create(...a) } } })) }));
const query = jest.fn();
jest.mock('../../src/db/pool.mts', () => ({ pool: { query: (...a: unknown[]) => query(...a) } }));
jest.mock('../../src/services/webhook.mts', () => ({ fireWebhooks: jest.fn() }));
const emit = jest.fn();
jest.mock('../../src/services/voiceTranscriptionEvent.mts', () => ({ emitVoiceTranscription: (...a: unknown[]) => emit(...a) }));

import { formatTranscription } from '../../src/services/formatting.mts';
import { __resetHeardFixCacheForTest } from '../../src/services/heardFix.mts';

const TTL = `
@prefix org1: <https://tealus.local/organon/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
org1:A a org1:Role ; rdfs:label "青山" ; skos:hiddenLabel "マオヤマ" ; org1:replaceTo "青山" ; org1:status "confirmed" .
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-heardfix-'));
const ttlPath = path.join(dir, 'organon.ttl');
fs.writeFileSync(ttlPath, TTL);
const saved = { sw: process.env.TRANSCRIPTION_HEARD_FIX, p: process.env.ORGANON_TTL_PATH };

beforeEach(() => {
  __resetHeardFixCacheForTest();
  process.env.ORGANON_TTL_PATH = ttlPath;
  create.mockReset().mockResolvedValue({ choices: [{ message: { content: 'マオヤマさん、聞こえますか。' } }] });
  query.mockReset().mockResolvedValue({ rows: [] });
  emit.mockReset();
});
afterAll(() => {
  if (saved.sw === undefined) delete process.env.TRANSCRIPTION_HEARD_FIX; else process.env.TRANSCRIPTION_HEARD_FIX = saved.sw;
  if (saved.p === undefined) delete process.env.ORGANON_TTL_PATH; else process.env.ORGANON_TTL_PATH = saved.p;
  fs.rmSync(dir, { recursive: true, force: true });
});

const savedText = () => query.mock.calls.find((c) => String(c[0]).includes("status = 'done', formatted_text"))?.[1][0];

test('ON: 整えた後の文の聞き違いを直して保存する。raw_text はそのまま渡す', async () => {
  process.env.TRANSCRIPTION_HEARD_FIX = '1';
  const out = await formatTranscription('m1', 'まおやまさん きこえますか', null, null, 1, 'voice', 'legacy');
  expect(out).toBe('青山さん、聞こえますか。');
  expect(savedText()).toBe('青山さん、聞こえますか。');
  expect(emit.mock.calls[0][2]).toMatchObject({ raw_text: 'まおやまさん きこえますか', formatted_text: '青山さん、聞こえますか。' });
});

test('★ 既定 (OFF) は整えた文を 1 文字も変えない', async () => {
  delete process.env.TRANSCRIPTION_HEARD_FIX;
  expect(await formatTranscription('m1', 'まおやまさん', null, null, 1, 'voice', 'legacy')).toBe('マオヤマさん、聞こえますか。');
});
