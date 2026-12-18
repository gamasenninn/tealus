/**
 * #564 AI が読める部屋を「頼んだ人が入っている部屋」に絞る (agent-server 側)。
 * - 依頼した人を処理の流れに持たせる (AsyncLocalStorage)。待ち行列に積むときも失わない
 * - 依頼ごとの使い捨ての鍵 → 中継 /tealus-scoped/<鍵>/ が X-Tealus-Requester を付けて本体へ流す
 * - Light v2 / Deep codex の道具 (tealus-mcp) の接続先を、依頼があるときは中継に向ける
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';

jest.mock('../../src/lib/logger.mts', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { runAsRequester, currentRequester, withCurrentRequester, issueScopedToken, requesterForToken, scopedTokenInfo } from '../../src/lib/requesterContext.mts';
import { createScopedProxy } from '../../src/routes/scopedProxy.mts';
import { buildLightV2McpConfig } from '../../src/agents/lightV2.mts';
import * as config from '../../src/config.mts';

const U = '11111111-1111-4111-8111-111111111111';

describe('依頼した人を処理の流れに持たせる', () => {
  it('runAsRequester の中では currentRequester が返り、外では null', async () => {
    expect(currentRequester()).toBeNull();
    await runAsRequester(U, async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(currentRequester()).toBe(U);
    });
    expect(currentRequester()).toBeNull();
  });

  it('★ withCurrentRequester で包んだ処理は、あとで別の流れから呼んでも依頼した人を持つ (待ち行列に積むとき)', async () => {
    let later: (() => string | null) | null = null;
    await runAsRequester(U, async () => { later = withCurrentRequester(() => currentRequester()); });
    expect(later!()).toBe(U);
  });

  it('依頼した人が無い (null / 空) なら何も持たない', async () => {
    await runAsRequester(null, async () => { expect(currentRequester()).toBeNull(); });
  });
});

describe('使い捨ての鍵', () => {
  it('発行した鍵から依頼した人を引ける。期限を過ぎたら引けない', () => {
    const now = 1_000_000;
    const t = issueScopedToken(U, { now, ttlMs: 1000 });
    expect(t).toMatch(/^[a-f0-9]{48}$/);
    expect(requesterForToken(t, now + 500)).toBe(U);
    expect(requesterForToken(t, now + 1001)).toBeNull();
    expect(requesterForToken('deadbeef', now)).toBeNull();
  });
});

describe('中継 /tealus-scoped/<鍵>/', () => {
  let upstream: http.Server;
  let seen: { url?: string; requester?: string; auth?: string; body?: string; method?: string }[] = [];
  let base: string;
  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ url: req.url, method: req.method, requester: req.headers['x-tealus-requester'] as string, auth: req.headers.authorization, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });
  afterAll(() => { upstream.close(); });
  beforeEach(() => { seen = []; });

  const appWith = () => { const a = express(); a.use('/tealus-scoped', createScopedProxy({ upstream: () => base })); return a; };

  it('★ 鍵の依頼した人を X-Tealus-Requester に付け、道と query と認証をそのまま本体へ流す', async () => {
    const t = issueScopedToken(U);
    const res = await request(appWith()).get(`/tealus-scoped/${t}/api/bot/messages?room_id=x`).set('Authorization', 'Bearer bot');
    expect(res.status).toBe(200);
    expect(seen[0]).toMatchObject({ url: '/api/bot/messages?room_id=x', requester: U, auth: 'Bearer bot', method: 'GET' });
  });

  it('本文 (JSON) もそのまま流す', async () => {
    const t = issueScopedToken(U);
    await request(appWith()).post(`/tealus-scoped/${t}/api/auth/login`).send({ login_id: 'a', password: 'b' });
    expect(JSON.parse(seen[0].body!)).toEqual({ login_id: 'a', password: 'b' });
  });

  it('★ 呼び出し側が自分で付けた X-Tealus-Requester は捨て、鍵の人に置き換える', async () => {
    const t = issueScopedToken(U);
    await request(appWith()).get(`/tealus-scoped/${t}/api/bot/rooms`).set('X-Tealus-Requester', '22222222-2222-4222-8222-222222222222');
    expect(seen[0].requester).toBe(U);
  });

  it.each([
    '/mcp',
    '/agent-api/cc-queue/pending',
    '/media/x.png',
    '/api',
    '/api/../mcp',
    '/api/%2e%2e/mcp',
    '/api/bot%2f..%2f..%2fmcp',
    '/api//bot/rooms',
    '/api/bot%5c..%5cmcp',   // 符号化した逆斜線 (生の逆斜線は送る側が / に直して .. を畳むので、ここまで届かない)
  ])('★ /api/ の外・崩れた道は 403 で、本体へ流さない: %s (リファクタリングループ 45)', async (p) => {
    const t = issueScopedToken(U);
    const res = await request(appWith()).get(`/tealus-scoped/${t}${p}`);
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('知らない鍵・期限切れの鍵は 403 で、本体へ流さない', async () => {
    const res = await request(appWith()).get('/tealus-scoped/0000/api/bot/rooms');
    expect(res.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  // ★ 12-18 LH「外に出さない」の札 (docs/18 §4.9): 手元の AI の鍵だけ X-Tealus-Local-Run: 1 を付ける (本体は付いていない便に札の部屋を見せない)
  it('★ 手元の AI の鍵 (localRun) だけ X-Tealus-Local-Run: 1 を付ける。ふつうの鍵には付けない', async () => {
    const local: string[] = [];
    const seenLocal = (r: { headers: Record<string, unknown> }) => local.push(String(r.headers['x-tealus-local-run'] ?? ''));
    upstream.prependListener('request', seenLocal as never);
    try {
      await request(appWith()).get(`/tealus-scoped/${issueScopedToken(U, { localRun: true })}/api/bot/rooms`);
      await request(appWith()).get(`/tealus-scoped/${issueScopedToken(U)}/api/bot/rooms`);
    } finally {
      upstream.removeListener('request', seenLocal as never);
    }
    expect(local).toEqual(['1', '']);
  });

  it('★ 呼び出し側が自分で付けた X-Tealus-Local-Run は捨てる (外の AI が手元の AI のふりをできない)', async () => {
    const local: string[] = [];
    const seenLocal = (r: { headers: Record<string, unknown> }) => local.push(String(r.headers['x-tealus-local-run'] ?? ''));
    upstream.prependListener('request', seenLocal as never);
    try {
      await request(appWith()).get(`/tealus-scoped/${issueScopedToken(U)}/api/bot/rooms`).set('X-Tealus-Local-Run', '1');
    } finally {
      upstream.removeListener('request', seenLocal as never);
    }
    expect(local).toEqual(['']);
  });

  it('ふつうの鍵は書く要求 (投稿など) もそのまま流す (本番の便)', async () => {
    const t = issueScopedToken(U);
    await request(appWith()).post(`/tealus-scoped/${t}/api/bot/push`).send({ room_id: 'r', content: 'x' });
    expect(seen[0]).toMatchObject({ url: '/api/bot/push', method: 'POST' });
  });
});

// ★ LH 段階 0 (docs/18 §4.7「試験で本物の部屋に書かない」): 試験の CLI に出す鍵は「書かない鍵」。
//   読む要求 (GET・HEAD) と道具のログイン (POST /api/auth/login) だけ本体へ流し、ほかの書く要求は流さずに記録して
//   「書いたことにして」返す。v2 (Codex) が道具を動かすのでハーネスでは止められない分を、中継で止める
describe('書かない鍵 (LH の試験)', () => {
  let upstream: http.Server;
  let seen: { url?: string; method?: string }[] = [];
  let base: string;
  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push({ url: req.url, method: req.method });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });
  afterAll(() => { upstream.close(); });
  beforeEach(() => { seen = []; });
  const appWith = () => { const a = express(); a.use('/tealus-scoped', createScopedProxy({ upstream: () => base })); return a; };

  it('鍵に「書かない」の印が残る (ふつうの鍵には付かない)', () => {
    expect(scopedTokenInfo(issueScopedToken(U, { dryRun: true }))).toEqual({ requesterId: U, dryRun: true, localRun: false });
    expect(scopedTokenInfo(issueScopedToken(U))).toEqual({ requesterId: U, dryRun: false, localRun: false });
    expect(scopedTokenInfo('deadbeef')).toBeNull();
  });

  it('読む要求は本体へ流す', async () => {
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith()).get(`/tealus-scoped/${t}/api/bot/messages?room_id=x`);
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ url: '/api/bot/messages?room_id=x', method: 'GET' }]);
  });

  it('★ 道具のログイン (POST /api/auth/login) は流す (流さないと道具が何も読めない)', async () => {
    const t = issueScopedToken(U, { dryRun: true });
    await request(appWith()).post(`/tealus-scoped/${t}/api/auth/login`).send({ login_id: 'a', password: 'b' });
    expect(seen).toEqual([{ url: '/api/auth/login', method: 'POST' }]);
  });

  it.each([
    ['post', '/api/bot/push'],
    ['post', '/api/bot/mark-read'],
    ['post', '/api/bot/tasks'],
    ['patch', '/api/bot/tasks/12'],
    ['put', '/api/rooms/r/messages/m'],
    ['delete', '/api/rooms/r'],
    ['post', '/api/auth/login%2f..%2f..%2fbot%2fpush'],   // ログインの道に見せかけた書く要求 (生の .. は送る側が畳むので符号化して送る)
  ] as const)('★ 書く要求 (%s %s) は本体へ流さず、書いたことにして 200 を返す', async (m, p) => {
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith())[m](`/tealus-scoped/${t}${p}`).send({ x: 1 });
    expect(seen).toEqual([]);
    if (p.includes('%2f')) { expect(res.status).toBe(403); return; }   // 崩れた道はそもそも断る
    expect([200, 201]).toContain(res.status);
    expect(JSON.stringify(res.body)).not.toMatch(/dry|試験/);   // ★ 12-15 小野さん「A」: 本番の成功と同じ形 (AI に試験だと気づかせない)
  });

  it('★ 書く要求の本文 (JSON) を読んで、本番と同じ形で返す (投稿なら頼まれた部屋と本文)', async () => {
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith()).post(`/tealus-scoped/${t}/api/bot/push`).send({ room_id: 'room-1', content: 'こんにちは' });
    expect(seen).toEqual([]);
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ room_id: 'room-1', content: 'こんにちは' });
  });
});

// ★ 12-16 (#692): 文字起こしの道具 (POST .../transcribe) は「あれば返す・無ければ文字起こしして書く」。
//   書かない鍵では POST を流さず、読むだけの口 (GET .../transcription) で今ある文字起こしを読んで、本番と同じ形で返す。
//   無ければ今までどおり「まだ処理中」(試験で新しく文字起こしを始めない)
describe('書かない鍵と文字起こし', () => {
  let upstream: http.Server;
  let seen: { url?: string; method?: string; auth?: string; requester?: string }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  let base: string;
  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push({ url: req.url, method: req.method, auth: String(req.headers.authorization ?? ''), requester: String(req.headers['x-tealus-requester'] ?? '') });
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });
  afterAll(() => { upstream.close(); });
  beforeEach(() => { seen = []; });
  const appWith = () => { const a = express(); a.use('/tealus-scoped', createScopedProxy({ upstream: () => base })); return a; };
  const MID = '11111111-1111-4111-8111-111111111111';
  const done = { status: 'done', message_type: 'video', formatted_text: '朝礼の文', raw_text: '朝礼', language: 'ja', cached: true, model: 'm', version: 1 };

  it('今ある文字起こしを読むだけの口で読み、そのまま返す (POST は流さない・道具の鍵と頼んだ人の印は付ける)', async () => {
    reply = { status: 200, body: done };
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith()).post(`/tealus-scoped/${t}/api/bot/messages/${MID}/transcribe`).set('Authorization', 'Bearer TOOL').send({});
    expect(seen).toEqual([{ url: `/api/bot/messages/${MID}/transcription`, method: 'GET', auth: 'Bearer TOOL', requester: U }]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(done);
  });

  it('★ 無ければ「まだ処理中」(文字起こしを始めない)。種類は本体の答えから', async () => {
    reply = { status: 200, body: { status: 'none', message_type: 'video' } };
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith()).post(`/tealus-scoped/${t}/api/bot/messages/${MID}/transcribe`).send({});
    expect(seen.map((x) => x.method)).toEqual(['GET']);
    expect(res.body).toMatchObject({ status: 'pending', message_type: 'video', formatted_text: null, cached: false });
  });

  it('★ 撮り直し (force_retranscribe) は読みにも行かず「まだ処理中」', async () => {
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith()).post(`/tealus-scoped/${t}/api/bot/messages/${MID}/transcribe`).send({ force_retranscribe: true });
    expect(seen).toEqual([]);
    expect(res.body).toMatchObject({ status: 'pending' });
  });

  it('本体が断れば (部屋にいない 403 など) その答えをそのまま返す (本番の POST も同じく断る)', async () => {
    reply = { status: 403, body: { error: 'このルームのメンバーではありません' } };
    const t = issueScopedToken(U, { dryRun: true });
    const res = await request(appWith()).post(`/tealus-scoped/${t}/api/bot/messages/${MID}/transcribe`).send({});
    expect(res.status).toBe(403);
    expect(res.body).toEqual(reply.body);
  });
});

describe('道具 (tealus-mcp) の接続先', () => {
  // ★ テストの環境には bot の資格が無いので、ここだけ設定して読み込み直す (無いと tealus の道具が組まれず空振りする)
  type Mods = { build: typeof buildLightV2McpConfig; rc: typeof import('../../src/lib/requesterContext.mts'); cfg: typeof config };
  const load = (): Mods => {
    process.env.TEALUS_BOT_ID = 'BOT_TEST';
    process.env.TEALUS_BOT_PASS = 'pass';
    let m!: Mods;
    jest.isolateModules(() => {
      m = {
        build: require('../../src/agents/lightV2.mts').buildLightV2McpConfig,
        rc: require('../../src/lib/requesterContext.mts'),
        cfg: require('../../src/config.mts'),
      };
    });
    return m;
  };
  afterAll(() => { delete process.env.TEALUS_BOT_ID; delete process.env.TEALUS_BOT_PASS; });

  it('依頼した人が無ければ、今までどおり本体へ直接', () => {
    const { build, cfg } = load();
    const mcp = build(undefined) as Record<string, { env?: Record<string, string> }>;
    expect(mcp.tealus).toBeDefined();
    expect(mcp.tealus.env!.TEALUS_API_URL).toBe(cfg.TEALUS_API_URL);
  });

  it('★ tealus の道具は required (codex が道具の付くのを待ってから始める)', () => {
    // 2026-10-18: codex 0.162.1 は MCP を裏で遅れて付ける。npx github: の tealus-mcp は 3〜4 秒かかり、
    //   AI が最初に見た道具の一覧に tealus が無く、10-17・10-18 の朝礼の議事録で「接続できない」になった
    const { build } = load();
    const mcp = build(undefined) as Record<string, { required?: boolean }>;
    expect(mcp.tealus.required).toBe(true);
  });

  it('★ required と組で、起動を待つ時間を 60 秒に延ばす (既定の 10 秒では、npx の写しが無いとき 16.5 秒で全部の回が失敗する)', () => {
    const { build } = load();
    const mcp = build(undefined) as Record<string, { startup_timeout_sec?: number }>;
    expect(mcp.tealus.startup_timeout_sec).toBe(60);
  });

  it('★ 依頼した人がいれば、中継 (127.0.0.1 の /tealus-scoped/<鍵>) へ向ける', async () => {
    const { build, rc, cfg } = load();
    await rc.runAsRequester(U, async () => {
      const mcp = build(undefined) as Record<string, { env?: Record<string, string> }>;
      expect(mcp.tealus).toBeDefined();
      const url = mcp.tealus.env!.TEALUS_API_URL;
      expect(url.startsWith(`http://127.0.0.1:${cfg.PORT}/tealus-scoped/`)).toBe(true);
      expect(url.split('/').pop()).toMatch(/^[a-f0-9]{48}$/);
      expect(rc.requesterForToken(url.split('/').pop()!)).toBe(U);
    });
  });

  // ★ LH 段階 0: CLI は別のプロセスなので、自分で作った鍵は agent-server の中継が知らない。鍵の口でもらった中継の URL をそのまま使う
  it('★ 接続先を渡すと (LH の CLI)、依頼した人がいてもいなくても、それを使う', async () => {
    const { build, rc } = load();
    const given = 'http://127.0.0.1:4000/tealus-scoped/abc';
    expect((build(undefined, { tealusApiUrl: given }) as Record<string, { env?: Record<string, string> }>).tealus.env!.TEALUS_API_URL).toBe(given);
    await rc.runAsRequester(U, async () => {
      expect((build(undefined, { tealusApiUrl: given }) as Record<string, { env?: Record<string, string> }>).tealus.env!.TEALUS_API_URL).toBe(given);
    });
  });
});

describe('中継は外からの要求を受けない (#564)', () => {
  const appWith = () => { const a = express(); a.use('/tealus-scoped', createScopedProxy({ upstream: () => 'http://127.0.0.1:9' })); return a; };
  it.each(['x-forwarded-for', 'cf-ray'])('★ %s が付いた要求 (Cloudflare / nginx / 本体経由で外から来たもの) は 403', async (h) => {
    const t = issueScopedToken(U);
    const res = await request(appWith()).get(`/tealus-scoped/${t}/api/bot/rooms`).set(h, '203.0.113.5');
    expect(res.status).toBe(403);
  });
});

describe('Light v2 の codex に渡す環境変数 (#565)', () => {
  it('★ 鍵を含まない一覧を渡し、API キーは apiKey で別に渡す', () => {
    const { buildLightV2CodexOptions } = require('../../src/agents/lightV2.mts') as typeof import('../../src/agents/lightV2.mts');
    const saved = { ...process.env };
    Object.assign(process.env, { TEALUS_BOT_PASS: 'p', DB_PASSWORD: 'd' });
    try {
      const opts = buildLightV2CodexOptions({}) as { env?: Record<string, string> };
      expect(opts.env).toBeDefined();
      expect(opts.env).not.toHaveProperty('TEALUS_BOT_PASS');
      expect(opts.env).not.toHaveProperty('DB_PASSWORD');
      expect(opts.env).not.toHaveProperty('OPENAI_API_KEY');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe('道具の結果の記録 (#567)', () => {
  const { describeToolCall } = require('../../src/agents/lightV2.mts') as typeof import('../../src/agents/lightV2.mts');
  it('★ 本文が「エラー」で始まる結果は TOOL_ERROR (以前は OK と記録され、grep FAILED で 0 件に見えた)', () => {
    const r = describeToolCall({ status: 'completed', server: 'tealus', tool: 'get_message_media', result: { content: [{ type: 'text', text: 'エラー: ファイルサイズが上限 (10MB) を超えています' }] } });
    expect(r.level).toBe('warn');
    expect(r.line).toMatch(/mcp_tool_call TOOL_ERROR: server=tealus tool=get_message_media/);
  });
  it('MCP の isError も TOOL_ERROR', () => {
    expect(describeToolCall({ status: 'completed', server: 's', tool: 't', result: { isError: true, content: [{ type: 'text', text: 'boom' }] } }).line).toMatch(/TOOL_ERROR/);
  });
  it('ふつうの結果は今までどおり OK', () => {
    const r = describeToolCall({ status: 'completed', server: 'tealus', tool: 'get_messages', result: { content: [{ type: 'text', text: '{"messages":[]}' }] } });
    expect(r).toMatchObject({ level: 'info' });
    expect(r.line).toMatch(/mcp_tool_call OK/);
  });
  it('error がある / status=failed は今までどおり FAILED', () => {
    expect(describeToolCall({ status: 'failed', server: 's', tool: 't', error: { message: 'x' } }).line).toMatch(/FAILED/);
    expect(describeToolCall({ status: 'failed', server: 's', tool: 't' }).line).toMatch(/status=failed/);
  });
});
