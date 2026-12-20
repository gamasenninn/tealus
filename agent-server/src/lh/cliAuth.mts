/**
 * LH の対話の CLI のログイン (docs/18 §5.4・docs/11 §5.6、2026-12-20 小野さん「①B」)。
 *
 * ブラウザで Tealus の「コマンドにログインする」を本人が押す → 本体が 127.0.0.1 の戻り先に使い切りの合札を付けて返す →
 * ここで待ち受けて受け取り、PKCE の verifier と一緒に鍵に替える。
 * ★ 鍵は ~/.tealus/lh-cli/state.json (フォルダごと本人だけ読める)。鍵・合札・verifier は画面にも記録にも出さない
 * ★ ログインの役目は「誰として動くか」を本人に決めさせること。AI の道具は今までどおり頼んだ人の「書かない鍵」で動く (守りの境目ではない、§5.4)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export interface CliUser { id: string; login_id: string; display_name: string }
export interface CliRoom { id: string; name: string }
export interface CliState { server: string; token?: string; user?: CliUser; room?: CliRoom }

export type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export const CLI_STATE_DIR = path.join(os.homedir(), '.tealus', 'lh-cli');
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(crypto.randomBytes(32));
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) };
}

export function newState(): string { return crypto.randomBytes(16).toString('hex'); }

/** 末尾の / を落とす。http(s) でなければ null */
export function normalizeServer(raw: string): string | null {
  const s = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.pathname !== '/' && u.pathname !== '' || u.search || u.hash || u.username || u.password) return null;
    return u.origin;
  } catch { return null; }
}

export function loginPageUrl(server: string, port: number, state: string, challenge: string): string {
  return `${server}/sso/cli-login?port=${port}&state=${state}&challenge=${challenge}`;
}

const DONE_HTML = '<!doctype html><meta charset="utf-8"><title>Tealus LH</title><body style="font-family:sans-serif;padding:2em"><h2>ログインしました</h2><p>このタブは閉じて、ターミナルに戻ってください。</p></body>';
const BAD_HTML = '<!doctype html><meta charset="utf-8"><title>Tealus LH</title><body style="font-family:sans-serif;padding:2em"><h2>ログインできませんでした</h2><p>ターミナルでもう一度 /login してください。</p></body>';

/**
 * 127.0.0.1 の空いた番号で待ち、/callback?code&state を 1 回だけ受ける。
 * ★ state が合わない呼び出しは捨てて待ち続ける (よそのページから叩かれても、本物の戻りを邪魔させない)
 */
export async function waitForCallback(state: string, timeoutMs = LOGIN_TIMEOUT_MS): Promise<{ port: number; code: Promise<string>; close: () => void }> {
  let resolve!: (c: string) => void; let reject!: (e: Error) => void;
  const code = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  code.catch(() => {});
  let done = false;
  const server = http.createServer((req, res) => {
    // ★ 監査 1 周目: どんな呼び出しでも落ちない (全角の state で timingSafeEqual が投げ、CLI ごと落ちていた)
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || u.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const c = u.searchParams.get('code') ?? '';
      const s = u.searchParams.get('state') ?? '';
      // 形を先に見る (16 進 32 桁 = 32 バイト) → 同じ長さのバイトで比べる
      if (done || !/^[0-9a-f]{32}$/.test(s) || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(state)) || !/^[A-Za-z0-9_-]{43}$/.test(c)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(BAD_HTML);
        return;
      }
      done = true;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(DONE_HTML);
      resolve(c);
    } catch {
      try { res.writeHead(400).end(); } catch { /* もう返した */ }
    }
  });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', () => res()); });
  const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('5 分のうちにログインが終わりませんでした')); } }, timeoutMs);
  const close = () => { clearTimeout(timer); server.close(); server.closeAllConnections?.(); };
  const port = (server.address() as { port: number }).port;
  return { port, code, close };
}

export async function exchangeCode(server: string, code: string, verifier: string, fetchFn: FetchFn): Promise<{ token: string; user: CliUser }> {
  const r = await fetchFn(`${server}/api/sso/cli-token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }) });
  const j = await r.json().catch(() => ({})) as { token?: unknown; user?: CliUser; error?: unknown };
  if (!r.ok || typeof j.token !== 'string' || !j.user?.id) throw new Error(`鍵に替えられませんでした (${r.status}${typeof j.error === 'string' ? ` ${j.error}` : ''})`);
  return { token: j.token, user: { id: j.user.id, login_id: j.user.login_id, display_name: j.user.display_name } };
}

/** ブラウザを開く (開けなくても URL は画面に出すので、手で開ける) */
export function openBrowser(url: string): void {
  void import('node:child_process').then(({ spawn }) => {
    const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* 手で開いてもらう */ }
  });
}

export interface BrowserLoginDeps { fetch: FetchFn; open: (url: string) => void; say: (line: string) => void; timeoutMs?: number }

export async function browserLogin(server: string, d: BrowserLoginDeps): Promise<{ token: string; user: CliUser }> {
  const state = newState();
  const { verifier, challenge } = pkcePair();
  const cb = await waitForCallback(state, d.timeoutMs);
  try {
    const url = loginPageUrl(server, cb.port, state, challenge);
    d.say('ブラウザで Tealus のログインを開きます。「コマンドにログインする」を押してください。');
    d.say(`開かないときは、この URL をブラウザに貼ってください:\n  ${url}`);
    d.open(url);
    const code = await cb.code;
    return await exchangeCode(server, code, verifier, d.fetch);
  } finally {
    cb.close();
  }
}

/** 鍵で本人を確かめる。鍵が切れていれば null (ほかの失敗は投げる) */
export async function whoami(server: string, token: string, fetchFn: FetchFn): Promise<CliUser | null> {
  const r = await fetchFn(`${server}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 401) return null;
  if (!r.ok) throw new Error(`本体が ${r.status} を返しました`);
  const j = await r.json() as { user?: CliUser };
  if (!j.user?.id) throw new Error('本体の答えに利用者がありません');
  return { id: j.user.id, login_id: j.user.login_id, display_name: j.user.display_name };
}

/** 本人が入っている部屋 (隠した部屋は除く)。1 対 1 は相手の名前 */
export async function listMyRooms(server: string, token: string, fetchFn: FetchFn): Promise<CliRoom[]> {
  const r = await fetchFn(`${server}/api/rooms`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`部屋の一覧がもらえません (${r.status})`);
  const j = await r.json() as { rooms?: Array<{ id: string; name?: string | null; type?: string; partner_display_name?: string | null; is_hidden?: boolean }> };
  return (j.rooms ?? []).filter((x) => !x.is_hidden).map((x) => ({
    id: x.id,
    name: x.type === 'direct' ? `${x.partner_display_name ?? '?'} (1 対 1)` : (x.name ?? '(名前なし)'),
  }));
}

export function loadCliState(dir = CLI_STATE_DIR): CliState | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as CliState;
    // ★ 監査 1 周目 任意: 読むときもアドレスの形を見る (そのままブラウザを開く道に渡るため)
    const server = typeof j.server === 'string' ? normalizeServer(j.server) : null;
    return server ? { ...j, server } : null;
  } catch { return null; }
}

/** ★ フォルダを作ったら本人だけにしてから書く (鍵が入る) */
export function saveCliState(st: CliState, restrict: (dir: string) => boolean, dir = CLI_STATE_DIR): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!restrict(dir)) throw new Error(`${dir} を本人だけにできないので、鍵を書きません`);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st, null, 2), { mode: 0o600 });
}
