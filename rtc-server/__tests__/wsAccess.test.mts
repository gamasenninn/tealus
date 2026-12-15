/**
 * 通話・トランシーバーの入口の守り (2026-10-26 小野さん判断、セキュリティチェックループの D)。
 * ★ 以前は鍵が無くても「名無し」で入れ、部屋のメンバーかも見ていなかった
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRoomMember, roomAccessNow } from '../wsAccess.mts';

// ★ 12-15 見直し D-1 (小野さん「使っていない」): 鍵なしで入れる例外 (同じマシンから直接 = agent-server の古い読み上げの送り) を消した。
//   今は鍵が無ければ、どこから来ても断る。例外が戻らないよう、入口の形を文字で確かめる
test('★ 鍵が無ければ、同じマシンからでも断る (古い読み上げの送りのための例外は消した)', async () => {
  const mod = await import('../wsAccess.mts') as Record<string, unknown>;
  assert.equal(mod.isLocalUnproxied, undefined);
  const src = (await import('node:fs')).readFileSync(new URL('../server.mts', import.meta.url), 'utf8');
  assert.match(src, /if \(!user\) \{\s*logger\.warn\(`\[WS\] 鍵の無い接続を断りました/);
  assert.doesNotMatch(src, /createPlainTransport|plainProduce/);
});

test('★★ メンバーかどうかは本体に聞く: 200 なら入れる、それ以外は断る', async () => {
  const calls: string[] = [];
  const ok = async (url: string, init?: RequestInit) => { calls.push(`${url} ${(init?.headers as Record<string, string>).Authorization}`); return new Response('{}', { status: 200 }); };
  const ng = async () => new Response('{}', { status: 403 });
  const room = '11111111-1111-4111-8111-111111111111';
  assert.equal(await checkRoomMember('http://127.0.0.1:3000', 'tok', room, ok), true);
  assert.deepEqual(calls, [`http://127.0.0.1:3000/api/rooms/${room} Bearer tok`]);
  assert.equal(await checkRoomMember('http://127.0.0.1:3000', 'tok', room, ng), false);
});

test('★ 部屋の ID の形が違えば本体に聞かずに断る / 本体に届かなければ断る', async () => {
  let called = false;
  const f = async () => { called = true; return new Response('{}', { status: 200 }); };
  assert.equal(await checkRoomMember('http://x', 'tok', 'default', f), false);
  assert.equal(await checkRoomMember('http://x', 'tok', '../admin', f), false);
  assert.equal(called, false);
  const boom = async () => { throw new Error('ECONNREFUSED'); };
  assert.equal(await checkRoomMember('http://x', 'tok', '11111111-1111-4111-8111-111111111111', boom), false);
});

// ★ 12-13 フォーム 11: 通話の途中で部屋から外された・無効にされた人を切る。確かめ直しで「外れた」と言えるのは
//   本体が断った (401・403・404) ときだけ。届かない・本体が 500 などは「分からない」(切らない。本体の再起動で全員を切らない)
test('★ roomAccessNow: 200 は member、401・403・404 は removed、それ以外と届かないは unknown', async () => {
  const room = '11111111-1111-4111-8111-111111111111';
  const st = (status: number) => async () => new Response('{}', { status });
  assert.equal(await roomAccessNow('http://x', 'tok', room, st(200)), 'member');
  for (const s of [401, 403, 404]) assert.equal(await roomAccessNow('http://x', 'tok', room, st(s)), 'removed');
  for (const s of [500, 502, 503]) assert.equal(await roomAccessNow('http://x', 'tok', room, st(s)), 'unknown');
  assert.equal(await roomAccessNow('http://x', 'tok', room, async () => { throw new Error('ECONNREFUSED'); }), 'unknown');
});
