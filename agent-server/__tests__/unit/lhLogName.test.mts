/**
 * LH の CLI (npm run lh) の記録の行は、agent-server の日ごとの記録 (agent-YYYY-MM-DD.log) に混ぜず lh-YYYY-MM-DD.log へ (12-16)。
 * ★ 12-15 の本物の試しで、CLI の行が本番の agent-server の記録に混ざった (本番の便の行と見分けにくい)
 * ★ 名前は AGENT_LOG_NAME で決め、CLI は起動の前読み (--import src/lh/logAsLh.mts) でそれを立てる
 *   (ESM は import を先に評価するので、run.mts の本文で立てても logger の方が先に作られてしまう。docs/05 §2a)
 */
import fs from 'node:fs';
import path from 'node:path';
import { logFileName } from '../../src/lib/logger.mts';

test('★ 既定は agent-%DATE%.log (今までどおり)', () => {
  expect(logFileName({})).toBe('agent-%DATE%.log');
});

test('★ AGENT_LOG_NAME=lh なら lh-%DATE%.log', () => {
  expect(logFileName({ AGENT_LOG_NAME: 'lh' })).toBe('lh-%DATE%.log');
});

test('★ 変な名前は使わず既定に戻す (道を作らせない)', () => {
  for (const v of ['../x', 'a/b', '', 'LH LOG']) expect(logFileName({ AGENT_LOG_NAME: v })).toBe('agent-%DATE%.log');
});

test('★ npm run lh は前読みで lh の名前を立ててから run.mts を動かす', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'));
  expect(pkg.scripts.lh).toBe('node --import ./src/lh/logAsLh.mts src/lh/run.mts');
  const pre = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'src', 'lh', 'logAsLh.mts'), 'utf8');
  expect(pre).toMatch(/process\.env\.AGENT_LOG_NAME\s*=\s*'lh'/);
  expect(pre).not.toMatch(/^import /m);   // 何も読まない (読むと logger が先に作られる恐れ)
});
