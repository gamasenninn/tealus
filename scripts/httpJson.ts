/**
 * 本体の API を JSON で呼ぶ (scripts の道具の共通部分)。
 *
 * ★ リファクタリングループ 31 (12-01): tealus-cli と例の bot 3 本 (bot-example・bot-poll・bot-api-test) が各自で書いていて、ずれていた。
 *   - bot-example と bot-poll は問い合わせ部 (?limit=5 など) を捨てて送っていた (url.pathname だけ)
 *   - bot-example は JSON でない応答 (502 の HTML など) で落ちた
 *   - 3 本とも https に繋がらず、時間切れも無かった (tealus-cli には両方あった)
 */
import http from 'node:http';
import https from 'node:https';

export interface RequestJsonOptions {
  body?: unknown;
  token?: string | null;
  /** 応答を待つ上限 (ミリ秒)。既定 30 秒 */
  timeoutMs?: number;
}

/**
 * base (http://localhost:3000 など) からの相対の道を呼び、応答を JSON として返す。
 * JSON でない応答は { raw: 本文 } で返す (落とさない。型は呼び出し側の interface に委ねる)
 */
export function requestJson<T>(base: string, method: string, urlPath: string, opts: RequestJsonOptions = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    const data = opts.body != null ? JSON.stringify(opts.body) : null;   // null・undefined は本文なし (GET に "null" を送らない)
    const url = new URL(urlPath, base);
    const proto = url.protocol === 'https:' ? https : http;
    const headers: Record<string, string | number> = { 'Content-Type': 'application/json' };
    if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);

    const req = proto.request({
      hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers,
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d) as T); } catch { resolve({ raw: d } as T); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`本体が ${timeoutMs / 1000} 秒応答しません`)));
    if (data) req.write(data);
    req.end();
  });
}
