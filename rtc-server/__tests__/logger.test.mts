/**
 * 記録を書き終えてから終わる (2026-12-14)。口 3100 が使用中で起動に失敗したとき、その行が記録に残っていなかった
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { exitAfterFlush } from '../logger.mts';

test('★ 書き終わった (finish) あとで終わる', async () => {
  const log = Object.assign(new EventEmitter(), { end() { setTimeout(() => log.emit('finish'), 20); } });
  const codes: number[] = [];
  exitAfterFlush(log, 1, (c) => codes.push(c), 1000);
  assert.deepEqual(codes, []);   // すぐには終わらない
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(codes, [1]);
});

test('書き終わらなくても時間で終わる (1 回だけ)', async () => {
  const log = Object.assign(new EventEmitter(), { end() {} });
  const codes: number[] = [];
  exitAfterFlush(log, 1, (c) => codes.push(c), 30);
  await new Promise((r) => setTimeout(r, 60));
  log.emit('finish');
  assert.deepEqual(codes, [1]);
});
