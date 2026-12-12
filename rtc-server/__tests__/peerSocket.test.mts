/**
 * 古い接続の close が、つなぎ直した新しい接続の peer を外さない (改善ループ 162、12-12)
 * ★ 回線が切り替わってつなぎ直す (rejoined) と peer.ws は新しい接続になる。そのあと keepalive が古い接続を切ると、
 *   close の手が peer.ws を null にして 15 秒後に peer を消していた
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { closingIsCurrent } from '../peerSocket.mts';

test('★ いまの接続の close だけが peer を外す', () => {
  const oldWs = {}; const newWs = {};
  assert.equal(closingIsCurrent(newWs, newWs), true);
  assert.equal(closingIsCurrent(newWs, oldWs), false);
});

test('すでに外れている (null) peer は、もう一度外さない', () => {
  assert.equal(closingIsCurrent(null, {}), false);
});
