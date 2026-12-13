/**
 * 1 人 (peer) の通り道は 4 本まで (2026-12-12 改善ループのフォーム 9 番 A)
 * ★ 通り道は全社で 101 個の口を分け合っている。1 人が作り続けると全員がつながらない
 * ★ ふつうは送り 1・受け 1 の 2 本 (通話の画面はつなぎ直しで作り直さない。トランシーバーも同じ peer に rejoined で入る = 改善ループ 163)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { canAddTransport, sameDirectionToClose, MAX_TRANSPORTS_PER_PEER } from '../transportLimit.mts';

test('上限は 4', () => {
  assert.equal(MAX_TRANSPORTS_PER_PEER, 4);
});

test('★ 4 本未満なら作れる、4 本あれば断る', () => {
  assert.equal(canAddTransport({}), true);
  assert.equal(canAddTransport({ a: 1, b: 2, c: 3 }), true);
  assert.equal(canAddTransport({ a: 1, b: 2, c: 3, d: 4 }), false);
  assert.equal(canAddTransport({ a: 1, b: 2, c: 3, d: 4, e: 5 }), false);
});

test('★ 改善ループ 163: 作っている途中の本数も数える (まとめて送られても上限を超えない)', () => {
  assert.equal(canAddTransport({}, 3), true);
  assert.equal(canAddTransport({}, 4), false);
  assert.equal(canAddTransport({ a: 1, b: 2 }, 2), false);
});

test('★ 改善ループ 163: 同じ向きの古い通り道だけを閉じる対象にする (新しい方・別の向き・Plain は残す)', () => {
  const ts = {
    oldSend: { appData: { direction: 'send' } },
    oldRecv: { appData: { direction: 'recv' } },
    plain: { appData: {} },
    newSend: { appData: { direction: 'send' } },
  };
  assert.deepEqual(sameDirectionToClose(ts, 'send', 'newSend'), ['oldSend']);
  assert.deepEqual(sameDirectionToClose(ts, 'recv', 'oldRecv'), []);
  assert.deepEqual(sameDirectionToClose(ts, undefined, 'newSend'), []);
});
