/**
 * 通り道 (transport) の記録に「誰の・送りか受けか」を添え、つながらないまま終わったものを残す (#686)。
 * ★ 2026-12-11 Android × 会社の Wi-Fi だけトランシーバーが届かない件で、記録から
 *   「どの端末の、どちら向きの通り道が止まっているか」を分けられなかった
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transportLabel, watchIceStart } from '../transportLog.mts';

test('★ 印は「利用者 ID の先頭 8 文字 / 向き」。向きが無ければ ?', () => {
  assert.equal(transportLabel('353c1076-5241-4542-bca8-9b259c47e5de', 'send'), '353c1076/send');
  assert.equal(transportLabel('cee09cbb-0241-41f7-932e-fc645024fb90', 'recv'), 'cee09cbb/recv');
  assert.equal(transportLabel('transceiver-ab12cd', undefined), 'transcei/?');
  assert.equal(transportLabel(null, 'send'), '?/send');
  // ★ 改善ループ 158: 向きは画面から来る文字列。send / recv 以外 (改行・長い文字列・型違い) は記録に入れない
  assert.equal(transportLabel('353c1076-5241', 'send\n[error] fake'), '353c1076/?');
  assert.equal(transportLabel('353c1076-5241', 'x'.repeat(500)), '353c1076/?');
  assert.equal(transportLabel('353c1076-5241', 42), '353c1076/?');
});

const fakeTimers = () => {
  const pending: Array<() => void> = [];
  return {
    setTimer: (fn: () => void) => { pending.push(fn); return pending.length; },
    fire: () => pending.splice(0).forEach((fn) => fn()),
  };
};

test('★★ 決めた時間がたっても ICE が new のままなら、「相手からの合図が 1 度も届いていない」と 1 行残す', () => {
  const t = fakeTimers();
  const lines: string[] = [];
  watchIceStart({ iceState: 'new' }, '353c1076/send', (l) => lines.push(l), 10_000, t.setTimer);
  assert.deepEqual(lines, []);
  t.fire();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /353c1076\/send/);
  assert.match(lines[0], /10 秒/);
  assert.match(lines[0], /new/);
});

test('★ つながっていれば (connected / completed) 何も書かない', () => {
  for (const state of ['connected', 'completed']) {
    const t = fakeTimers();
    const lines: string[] = [];
    watchIceStart({ iceState: state }, 'x/send', (l) => lines.push(l), 10_000, t.setTimer);
    t.fire();
    assert.deepEqual(lines, [], state);
  }
});

test('★ もう閉じた通り道 (closed) は書かない (人が自分で切った)', () => {
  const t = fakeTimers();
  const lines: string[] = [];
  watchIceStart({ iceState: 'new', closed: true }, 'x/send', (l) => lines.push(l), 10_000, t.setTimer);
  t.fire();
  assert.deepEqual(lines, []);
});
