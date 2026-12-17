/**
 * docs/19 §4.3 モニターの画面の socket。チャットの socket (services/socket.ts) とは別の 1 本。
 * ★ auth.monitor = true を渡すと、本体は「出してよい部屋」だけに入れる (管理者でも全部屋には入れない)。
 * ★ この socket からは room:join を送らない (入る部屋は本体が決める)。書く送りもしない (§9 モニターは読むだけ)
 */
import { io, type Socket } from 'socket.io-client';
import { api } from './api';
import { BUILD_ID } from '../utils/buildVersion';

/** 本体に渡す認証 (テストで中身を確かめる) */
export function monitorSocketAuth(token: string | null): Record<string, unknown> {
  return { token, build: BUILD_ID, monitor: true };
}

const RETRY_MS = 5000;
const RETRY_MAX_MS = 60_000;

export function connectMonitorSocket(): Socket {
  const s = io('/', {
    // つなぎ直すたびに最新の鍵を渡す (チャットの socket と同じ、docs/05 §5)
    auth: (cb) => cb(monitorSocketAuth(api.token)),
    transports: ['websocket', 'polling'],
  });
  // ★ 本体のミドルウェアに断られた socket は socket.io が自動でつなぎ直さない (services/socket.ts と同じ穴)。
  //   壁の画面は誰も読み込み直さないので、少し待って自分でつなぐ (断られ続けたら倍にしていく)
  let retryMs = RETRY_MS;
  s.on('connect', () => { retryMs = RETRY_MS; });
  s.on('connect_error', () => {
    if (s.active) return;
    setTimeout(() => { if (!s.connected && !closed) s.connect(); }, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  });
  let closed = false;
  const disconnect = s.disconnect.bind(s);
  s.disconnect = () => { closed = true; return disconnect(); };
  return s;
}
