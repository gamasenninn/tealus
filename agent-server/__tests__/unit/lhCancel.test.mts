/**
 * ★ 12-30 #701 の 5 (全体監査 2026-12-29「止めるボタンが LH の便に効かない」、docs/18 §4.7 の「止める」)。
 * LH の便を lightRegistry に止める合図つきで登録し、止めるボタンで:
 *   (a) ループはモデルの前・道具の前に止まる (b) 走っているモデルの fetch は打ち切る・列で待つ分は始めない
 *   (c) 走っている道具は待たずに抜ける (d) シェルの台本の箱は名前で止める
 * 止められた便は答えもファイルも出さない (止めた知らせは /agent/cancel が出す。v2 と同じ)
 */
import { runLocalLoop, type LoopTools } from '../../src/lh/localLoop.mts';
import { LhCancelledError } from '../../src/lh/cancel.mts';
import { makeOpenAiPort, makeOllamaPort, type ChatResult, type ModelPort, type ToolSpec } from '../../src/lh/modelPort.mts';
import { runInBox, newWorkspace, type DockerRunner, type ExecResult } from '../../src/lh/shellBox.mts';
import { processLightLH, type LhBackendDeps, type RunLocalArgs } from '../../src/lh/localBackend.mts';
import * as lightRegistry from '../../src/agents/lightRegistry.mts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const spec: ToolSpec = { type: 'function', function: { name: 'list_rooms', description: '部屋の一覧', parameters: { type: 'object', properties: {} } } };
const reply = (m: Partial<ChatResult['message']>): ChatResult => ({ message: { role: 'assistant', content: '', ...m }, model: 'fake', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false });
const tick = () => new Promise((r) => setImmediate(r));

/** 合図が来るまで返らない口 (合図で LhCancelledError) */
function hangingPort(seen: Array<AbortSignal | undefined>): ModelPort {
  return {
    model: 'fake',
    chat(_m, _t, _ms, signal) {
      seen.push(signal);
      return new Promise((_res, rej) => { signal?.addEventListener('abort', () => rej(new LhCancelledError()), { once: true }); });
    },
  };
}

describe('runLocalLoop: 止める合図', () => {
  it('始める前に止められていたら、モデルを呼ばずに LhCancelledError', async () => {
    const ac = new AbortController();
    ac.abort();
    const called: number[] = [];
    const port: ModelPort = { model: 'f', async chat() { called.push(1); return reply({ content: 'x' }); } };
    await expect(runLocalLoop({ system: 's', request: 'q', port, tools: { specs: [spec], call: async () => '' }, now: () => 0, signal: ac.signal })).rejects.toBeInstanceOf(LhCancelledError);
    expect(called).toHaveLength(0);
  });

  it('モデルを呼んでいる途中に止めると、口に合図が渡っていて打ち切られる (答えなしで LhCancelledError)', async () => {
    const ac = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const p = runLocalLoop({ system: 's', request: 'q', port: hangingPort(seen), tools: { specs: [spec], call: async () => '' }, now: () => 0, signal: ac.signal });
    await tick();
    expect(seen[0]).toBe(ac.signal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(LhCancelledError);
  });

  it('モデルが道具を選んだ後に止められていたら、道具を呼ばない', async () => {
    const ac = new AbortController();
    const calls: string[] = [];
    const port: ModelPort = { model: 'f', async chat() { ac.abort(); return reply({ tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }); } };
    await expect(runLocalLoop({ system: 's', request: 'q', port, tools: { specs: [spec], call: async (n) => { calls.push(n); return ''; } }, now: () => 0, signal: ac.signal })).rejects.toBeInstanceOf(LhCancelledError);
    expect(calls).toHaveLength(0);
  });

  it('走っている道具が返らなくても、止めたら待たずに抜ける', async () => {
    const ac = new AbortController();
    const port: ModelPort = { model: 'f', async chat() { return reply({ tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }); } };
    let started = false;
    const tools: LoopTools = { specs: [spec], call: () => { started = true; return new Promise<string>(() => {}); } };
    const p = runLocalLoop({ system: 's', request: 'q', port, tools, now: () => 0, signal: ac.signal });
    await tick(); await tick();
    expect(started).toBe(true);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(LhCancelledError);
  });

  it('合図が無ければ今までどおり (口の 4 つ目の引数は undefined)', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const port: ModelPort = { model: 'f', async chat(_m, _t, _ms, signal) { seen.push(signal); return reply({ content: '答え' }); } };
    const r = await runLocalLoop({ system: 's', request: 'q', port, tools: { specs: [spec], call: async () => '' }, now: () => 0 });
    expect(r.answer).toBe('答え');
    expect(seen).toEqual([undefined]);
  });
});

/** 合図が来るまで返らない fetch (合図で AbortError) */
function hangingFetch(signals: AbortSignal[]) {
  return ((_url: string, init: { signal: AbortSignal }) => {
    signals.push(init.signal);
    return new Promise((_res, rej) => { init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); });
  }) as unknown as typeof fetch;
}

describe.each([
  ['OpenAI 互換の口', (f: typeof fetch) => makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: f })],
  ['Ollama の口', (f: typeof fetch) => makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: f })],
])('%s: 止める合図', (_name, make) => {
  it('走っている fetch を打ち切り、時間切れでなく LhCancelledError で返す', async () => {
    const signals: AbortSignal[] = [];
    const port = make(hangingFetch(signals));
    const ac = new AbortController();
    const p = port.chat([{ role: 'user', content: 'q' }], [], 60_000, ac.signal);
    await tick();
    expect(signals).toHaveLength(1);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(LhCancelledError);
    expect(signals[0].aborted).toBe(true);
  });

  it('列で待っている呼び出しは、止められたら始めない', async () => {
    const signals: AbortSignal[] = [];
    const port = make(hangingFetch(signals));
    const first = new AbortController();
    const second = new AbortController();
    const p1 = port.chat([{ role: 'user', content: '1' }], [], 60_000, first.signal);
    const p2 = port.chat([{ role: 'user', content: '2' }], [], 60_000, second.signal);
    await tick();
    second.abort();
    first.abort();
    await expect(p1).rejects.toBeInstanceOf(LhCancelledError);
    await expect(p2).rejects.toBeInstanceOf(LhCancelledError);
    expect(signals).toHaveLength(1);
  });
});

describe('runInBox: 止める合図で台本の箱を名前で止める', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'lhcancel-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const OK: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false };

  it('走っている間に止めると docker rm -f <その箱の名前> を呼ぶ', async () => {
    const calls: string[][] = [];
    let finishRun: (r: ExecResult) => void = () => {};
    const docker: DockerRunner = {
      exec(args) {
        calls.push(args);
        if (args[0] === 'volume') return Promise.resolve({ ...OK, stdout: 'tmpfs\n' });
        if (args[0] === 'run') return new Promise<ExecResult>((res) => { finishRun = res; });
        if (args[0] === 'rm') { finishRun({ ...OK, code: 137 }); return Promise.resolve(OK); }
        return Promise.resolve(OK);
      },
    };
    const ws = newWorkspace(root);
    ws.opened = true;
    const ac = new AbortController();
    const p = runInBox({ code: 'while True: pass', ws, step: 1, docker, signal: ac.signal });
    await tick();
    const run = calls.find((a) => a[0] === 'run')!;
    const name = run[run.indexOf('--name') + 1];
    expect(calls.some((a) => a[0] === 'rm')).toBe(false);
    ac.abort();
    await p;
    expect(calls.filter((a) => a[0] === 'rm')[0]).toEqual(['rm', '-f', name]);
  });

  it('始める前に止められていたら箱を立てない', async () => {
    const calls: string[][] = [];
    const docker: DockerRunner = { async exec(args) { calls.push(args); return { ...OK, stdout: 'tmpfs\n' }; } };
    const ws = newWorkspace(root);
    ws.opened = true;
    const ac = new AbortController();
    ac.abort();
    await expect(runInBox({ code: 'x', ws, step: 1, docker, signal: ac.signal })).rejects.toBeInstanceOf(LhCancelledError);
    expect(calls.some((a) => a[0] === 'run')).toBe(false);
  });
});

describe('processLightLH: 止めるボタン (lightRegistry)', () => {
  function setup(runLocal: (a: RunLocalArgs) => Promise<unknown>) {
    const posts: string[] = [];
    const files: string[] = [];
    const deps: LhBackendDeps = {
      requester: () => 'user-1',
      keyUrlFor: () => 'http://127.0.0.1:1/tealus-scoped/tok',
      roomTools: () => ({}),
      runLocal: runLocal as LhBackendDeps['runLocal'],
    };
    const output = {
      pushStatus: async () => {},
      pushMessage: async (_r: string, c: string) => { posts.push(c); },
      pushFile: async (_r: string, _b: Buffer, n: string) => { files.push(n); },
    };
    return { deps, output, posts, files };
  }

  it('走っている間は登録されていて、止めると runLocal の合図が立ち、何も出さずに null。終わったら登録を外す', async () => {
    let got: AbortSignal | undefined;
    const s = setup((a) => { got = a.signal; return new Promise((_res, rej) => { a.signal?.addEventListener('abort', () => rej(new LhCancelledError()), { once: true }); }); });
    const p = processLightLH({ roomId: 'room-c1', prompt: '依頼', workspacePath: '/w', output: s.output }, s.deps);
    await tick();
    expect(lightRegistry.isRunning('room-c1')).toBe(true);
    expect(lightRegistry.cancel('room-c1').was_running).toBe(true);
    expect(got?.aborted).toBe(true);
    expect(await p).toBeNull();
    expect(s.posts).toEqual([]);
    expect(lightRegistry.isRunning('room-c1')).toBe(false);
  });

  it('止めた後に答えとファイルが返ってきても出さない', async () => {
    const s = setup(async (a) => {
      lightRegistry.cancel('room-c2');
      expect(a.signal?.aborted).toBe(true);
      return { answer: '答え', model: 'm', refused: [], loop: { answer: '答え', steps: [], stopped: 'answer' }, files: [{ name: 'a.xlsx', data: Buffer.from('x') }] };
    });
    expect(await processLightLH({ roomId: 'room-c2', prompt: '依頼', output: s.output }, s.deps)).toBeNull();
    expect(s.posts).toEqual([]);
    expect(s.files).toEqual([]);
  });

  it('止めていない便はいつもどおり答えを出し、登録を外す', async () => {
    const s = setup(async () => ({ answer: '答え', model: 'm', refused: [], loop: { answer: '答え', steps: [], stopped: 'answer' } }));
    expect(await processLightLH({ roomId: 'room-c3', prompt: '依頼', output: s.output }, s.deps)).toBe('答え');
    expect(s.posts).toEqual(['答え']);
    expect(lightRegistry.isRunning('room-c3')).toBe(false);
  });
});
