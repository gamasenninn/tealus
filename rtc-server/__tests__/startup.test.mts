/**
 * 口が使用中のとき、WebSocketServer があっても落ちずに理由を扱える (12-14、3 回黙って止まった件)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { listenOrExplain } from '../startup.mts';

test('★ 口が使用中なら onFail が 1 回だけ呼ばれる (Unhandled error で落ちない)', async () => {
  const holder = http.createServer();
  await new Promise<void>((r) => holder.listen(0, r));
  const port = (holder.address() as AddressInfo).port;

  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: '/ws' });
  const fails: string[] = [];
  await new Promise<void>((resolve) => {
    listenOrExplain(server, wss, port, () => { fails.push('listening?'); resolve(); }, (err) => { fails.push(String(err.code)); setTimeout(resolve, 50); });
  });
  assert.deepEqual(fails, ['EADDRINUSE']);
  wss.close(); holder.close();
});

test('空いていれば onListening', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: '/ws' });
  let ok = false;
  await new Promise<void>((resolve) => listenOrExplain(server, wss, 0, () => { ok = true; resolve(); }, () => resolve()));
  assert.equal(ok, true);
  wss.close(); server.close();
});

test('★ Ctrl+C (SIGINT) と SIGTERM で終わる処理を呼ぶ (mediasoup の受け手があっても終わるように)', async () => {
  const { EventEmitter } = await import('node:events');
  const { exitOnSignals } = await import('../startup.mts');
  const proc = new EventEmitter();
  const got: string[] = [];
  exitOnSignals(proc as never, (s) => got.push(s));
  proc.emit('SIGINT');
  proc.emit('SIGTERM');
  assert.deepEqual(got, ['SIGINT', 'SIGTERM']);
});
