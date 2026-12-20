/**
 * LH の対話の CLI のログイン (lh/cliAuth.mts、docs/18 §5.4・docs/11 §5.6)。
 * ★ 127.0.0.1 で待ち、state が合う戻りだけを受ける・PKCE の challenge は verifier の sha256・鍵のフォルダは絞ってから書く
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  pkcePair, newState, normalizeServer, loginPageUrl, waitForCallback, exchangeCode, browserLogin,
  whoami, listMyRooms, loadCliState, saveCliState, type FetchFn,
} from '../../src/lh/cliAuth.mts';

const res = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const CODE = 'c'.repeat(43);

describe('cliAuth', () => {
  it('PKCE: challenge は verifier の sha256 の base64url (43 字)', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const want = crypto.createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(challenge).toBe(want);
    expect(newState()).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each([
    ['https://tealus.example.com/', 'https://tealus.example.com'],
    ['  http://127.0.0.1:3000  ', 'http://127.0.0.1:3000'],
    ['ftp://x.example.com', null],
    ['https://x.example.com/path', null],
    ['https://user:pw@x.example.com', null],
    ['not a url', null],
  ])('normalizeServer(%s)', (raw, want) => { expect(normalizeServer(raw)).toBe(want); });

  it('ログインの画面の URL', () => {
    expect(loginPageUrl('https://t.example.com', 51234, 'a'.repeat(32), 'b'.repeat(43)))
      .toBe(`https://t.example.com/sso/cli-login?port=51234&state=${'a'.repeat(32)}&challenge=${'b'.repeat(43)}`);
  });

  describe('waitForCallback (本物の 127.0.0.1)', () => {
    it('★ state が合う /callback だけを受け、合わない呼び出しは捨てて待ち続ける', async () => {
      const state = newState();
      const cb = await waitForCallback(state, 5_000);
      try {
        expect(cb.port).toBeGreaterThan(0);
        const base = `http://127.0.0.1:${cb.port}`;
        expect((await fetch(`${base}/callback?code=${CODE}&state=${'0'.repeat(32)}`)).status).toBe(400);
        expect((await fetch(`${base}/other`)).status).toBe(404);
        expect((await fetch(`${base}/callback?code=short&state=${state}`)).status).toBe(400);
        // ★ 監査 1 周目: 全角の state (文字数は同じ・バイト数は違う) でも落ちない
        expect((await fetch(`${base}/callback?code=${CODE}&state=${encodeURIComponent('あ'.repeat(32))}`)).status).toBe(400);
        expect((await fetch(`${base}/callback?code=${CODE}&state=${state}x`)).status).toBe(400);
        const ok = await fetch(`${base}/callback?code=${CODE}&state=${state}`);
        expect(ok.status).toBe(200);
        expect(await ok.text()).toContain('ログインしました');
        await expect(cb.code).resolves.toBe(CODE);
        // 2 回目は受けない
        expect((await fetch(`${base}/callback?code=${'d'.repeat(43)}&state=${state}`)).status).toBe(400);
      } finally { cb.close(); }
    });

    it('期限までに戻らなければ失敗する', async () => {
      const cb = await waitForCallback(newState(), 50);
      try { await expect(cb.code).rejects.toThrow(/5 分のうちに/); } finally { cb.close(); }
    });
  });

  it('★ browserLogin: 開いた画面から戻りを受け、verifier と一緒に鍵に替える', async () => {
    let opened = '';
    const calls: Array<{ url: string; body?: string }> = [];
    const fetchFn: FetchFn = async (url, init) => { calls.push({ url, body: init?.body }); return res(200, { token: 'TOKEN', user: { id: 'u1', login_id: 'E1', display_name: '田中' } }); };
    const said: string[] = [];
    const r = await browserLogin('https://t.example.com', {
      fetch: fetchFn,
      say: (l) => said.push(l),
      timeoutMs: 5_000,
      open: (url) => {
        opened = url;
        const u = new URL(url);
        void fetch(`http://127.0.0.1:${u.searchParams.get('port')}/callback?code=${CODE}&state=${u.searchParams.get('state')}`);
      },
    });
    expect(r).toEqual({ token: 'TOKEN', user: { id: 'u1', login_id: 'E1', display_name: '田中' } });
    const u = new URL(opened);
    expect(u.origin + u.pathname).toBe('https://t.example.com/sso/cli-login');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://t.example.com/api/sso/cli-token');
    const body = JSON.parse(calls[0].body!);
    expect(body.code).toBe(CODE);
    const ch = crypto.createHash('sha256').update(body.verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(ch).toBe(u.searchParams.get('challenge'));
    expect(said.join('\n')).toContain(opened);   // 開かないときのために URL を画面に出す
    expect(said.join('\n')).not.toContain('TOKEN');
  });

  it('exchangeCode: 断られたら投げる (鍵の形も見る)', async () => {
    await expect(exchangeCode('https://t', CODE, 'v', async () => res(400, { error: 'ログインをやり直してください' }))).rejects.toThrow(/400 ログインをやり直して/);
    await expect(exchangeCode('https://t', CODE, 'v', async () => res(200, { user: { id: 'u' } }))).rejects.toThrow();
  });

  it('whoami: 401 は null、ほかの失敗は投げる、鍵は Bearer で送る', async () => {
    let auth = '';
    const ok: FetchFn = async (_u, init) => { auth = init?.headers?.Authorization ?? ''; return res(200, { user: { id: 'u1', login_id: 'E1', display_name: '田中', role: 'user' } }); };
    expect(await whoami('https://t', 'K', ok)).toEqual({ id: 'u1', login_id: 'E1', display_name: '田中' });
    expect(auth).toBe('Bearer K');
    expect(await whoami('https://t', 'K', async () => res(401, {}))).toBeNull();
    await expect(whoami('https://t', 'K', async () => res(500, {}))).rejects.toThrow(/500/);
  });

  it('listMyRooms: 隠した部屋は外し、1 対 1 は相手の名前', async () => {
    const f: FetchFn = async () => res(200, { rooms: [
      { id: 'r1', name: '業務', type: 'group' },
      { id: 'r2', name: null, type: 'direct', partner_display_name: '佐藤' },
      { id: 'r3', name: '隠した', type: 'group', is_hidden: true },
    ] });
    expect(await listMyRooms('https://t', 'K', f)).toEqual([{ id: 'r1', name: '業務' }, { id: 'r2', name: '佐藤 (1 対 1)' }]);
  });

  describe('鍵のファイル', () => {
    let dir: string;
    beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lhcli-')), 'lh-cli'); });
    afterEach(() => { fs.rmSync(path.dirname(dir), { recursive: true, force: true }); });

    it('★ フォルダを絞ってから書き、読み戻せる', () => {
      const seen: string[] = [];
      saveCliState({ server: 'https://t', token: 'K', user: { id: 'u', login_id: 'E', display_name: '田中' } }, (d) => { seen.push(d); return true; }, dir);
      expect(seen).toEqual([dir]);
      expect(loadCliState(dir)).toEqual({ server: 'https://t', token: 'K', user: { id: 'u', login_id: 'E', display_name: '田中' } });
    });

    it('★ 絞れなければ鍵を書かない', () => {
      expect(() => saveCliState({ server: 'https://t', token: 'K' }, () => false, dir)).toThrow(/本人だけにできない/);
      expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(false);
    });

    it('★ アドレスの形が崩れたファイルは読まない', () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ server: 'file:///C:/x', token: 'K' }));
      expect(loadCliState(dir)).toBeNull();
    });

    it('無い・壊れたファイルは null', () => {
      expect(loadCliState(dir)).toBeNull();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), '{');
      expect(loadCliState(dir)).toBeNull();
    });
  });
});
