/**
 * ★ 12-18 LH (docs/18 §7.3 ①): 本番の差し替え口から手元の AI を呼ぶ口 (processLightLH)。
 * 届くまでは本番で ON にしない。ここで確かめるのは出口の決まり (v2 と同じ) と「外に落とさず断る」(§4.9)
 */
import { processLightLH, LH_UNAVAILABLE_MESSAGE, envWithThink } from '../../src/lh/localBackend.mts';
import type { LhBackendDeps } from '../../src/lh/localBackend.mts';
import { GpuBusyError } from '../../src/lh/gpuBusy.mts';
import { loadLightBackend, resetForTest } from '../../src/agents/lightBackendLoader.mts';

function setup(over: Partial<LhBackendDeps> = {}) {
  const posts: string[] = [];
  const statuses: string[] = [];
  const calls: Array<Record<string, unknown>> = [];
  const deps: LhBackendDeps = {
    requester: () => 'user-1',
    keyUrlFor: (u) => `http://127.0.0.1:1/tealus-scoped/tok-${u}`,
    roomTools: () => ({}),
    runLocal: async (a) => { calls.push(a as unknown as Record<string, unknown>); return { answer: '答えです', model: 'm', added: [], refused: [], loop: { answer: '答えです', steps: [], stopped: 'answer' } } as never; },
    ...over,
  };
  const output = {
    pushStatus: async (_r: string, s: string) => { statuses.push(s); },
    pushMessage: async (_r: string, c: string) => { posts.push(c); },
  };
  return { deps, output, posts, statuses, calls };
}

describe('processLightLH', () => {
  it('★ 12-20 スキル: 部屋の ID・作業場所・素の問いを引数で渡す (依頼の文からは拾わない)', async () => {
    const s = setup();
    await processLightLH({ roomId: 'room-1', prompt: '組み立てた依頼', workspacePath: '/w/agent/room-1', question: '請求書を PDF で', output: s.output }, s.deps);
    expect(s.calls[0]).toMatchObject({ roomId: 'room-1', workspacePath: '/w/agent/room-1', questions: ['請求書を PDF で'] });
    const t = setup();
    await processLightLH({ roomId: 'room-1', prompt: '組み立てた依頼', workspacePath: '/w', output: t.output }, t.deps);
    expect(t.calls[0].questions).toBeUndefined();   // 素の問いが無ければスキルは選ばない
  });

  it('答えを部屋に出し、頼んだ人の鍵で道具を開く。途中表示は最後に空へ戻す', async () => {
    const s = setup();
    const r = await processLightLH({ roomId: 'room-1', prompt: '依頼', workspacePath: '/w', output: s.output }, s.deps);
    expect(r).toBe('答えです');
    expect(s.posts).toEqual(['答えです']);
    expect(s.calls[0]).toMatchObject({ request: '依頼', keyUrl: 'http://127.0.0.1:1/tealus-scoped/tok-user-1' });
    expect(s.statuses[0]).toBe('thinking');
    expect(s.statuses[s.statuses.length - 1]).toBe('idle');
  });

  it('4,000 字を超える答えは分けて出す', async () => {
    const long = ('あ'.repeat(3000) + '\n').repeat(3);
    const s = setup({ runLocal: async () => ({ answer: long, model: 'm', refused: [], loop: { answer: long, steps: [], stopped: 'answer' } }) as never });
    await processLightLH({ roomId: 'room-1', prompt: '依頼', output: s.output }, s.deps);
    expect(s.posts.length).toBeGreaterThan(1);
    expect(s.posts.every((p) => p.length <= 4000)).toBe(true);
  });

  it('答えが空なら「応答が取得できませんでした」(v2 と同じ)', async () => {
    const s = setup({ runLocal: async () => ({ answer: null, model: 'm', refused: [], loop: { answer: null, steps: [], stopped: 'max_steps' } }) as never });
    expect(await processLightLH({ roomId: 'room-1', prompt: '依頼', output: s.output }, s.deps)).toBeNull();
    expect(s.posts).toEqual(['応答が取得できませんでした。再度お試しください。']);
  });

  it('★ 手元の AI が落ちたら外 (Codex) に落とさず断る', async () => {
    const s = setup({ runLocal: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); } });
    expect(await processLightLH({ roomId: 'room-1', prompt: '依頼', output: s.output }, s.deps)).toBeNull();
    expect(s.posts).toEqual([LH_UNAVAILABLE_MESSAGE]);
    expect(s.statuses[s.statuses.length - 1]).toBe('idle');
  });

  it('★ 12-23 GPU の札で断ったときは、そのわけを部屋に出す (docs/18 §6.12)', async () => {
    const s = setup({ runLocal: async () => { throw new GpuBusyError('今はこの PC で 議事録の文字起こし (19:05 から) が動いているので、手元の AI は答えられません (中身は外の AI には渡していません)。終わってから頼み直してください'); } });
    expect(await processLightLH({ roomId: 'room-1', prompt: '依頼', output: s.output }, s.deps)).toBeNull();
    expect(s.posts).toEqual(['今はこの PC で 議事録の文字起こし (19:05 から) が動いているので、手元の AI は答えられません (中身は外の AI には渡していません)。終わってから頼み直してください']);
    expect(s.statuses[s.statuses.length - 1]).toBe('idle');
  });

  it('★ 頼んだ人が分からなければ走らせない (全権の鍵に落とさない)', async () => {
    const s = setup({ requester: () => null });
    expect(await processLightLH({ roomId: 'room-1', prompt: '依頼', output: s.output }, s.deps)).toBeNull();
    expect(s.calls).toHaveLength(0);
    expect(s.posts).toEqual([LH_UNAVAILABLE_MESSAGE]);
  });

  it('委譲 (suppressAutoPost) は部屋に出さず答えを返す・失敗は投げる', async () => {
    const s = setup();
    expect(await processLightLH({ roomId: 'room-1', prompt: '依頼', suppressAutoPost: true, output: s.output }, s.deps)).toBe('答えです');
    expect(s.posts).toEqual([]);
    const f = setup({ runLocal: async () => { throw new Error('x'); } });
    await expect(processLightLH({ roomId: 'room-1', prompt: '依頼', suppressAutoPost: true, output: f.output }, f.deps)).rejects.toThrow('x');
    expect(f.posts).toEqual([]);
  });

  it('部屋の道具 (読むだけにした dbhub) と社内 DB の知識の条件を渡す', async () => {
    const s = setup({ roomTools: () => ({ hksdb: { command: 'npx', args: [] } }) });
    await processLightLH({ roomId: 'room-1', prompt: '依頼', workspacePath: '/w', knowledge: true, dbKnowledge: true, output: s.output }, s.deps);
    expect(s.calls[0]).toMatchObject({ borrowed: { hksdb: { command: 'npx', args: [] } }, dbKnowledge: true });
    const t = setup();
    await processLightLH({ roomId: 'room-1', prompt: '依頼', knowledge: false, dbKnowledge: true, output: t.output }, t.deps);
    expect(t.calls[0]).toMatchObject({ dbKnowledge: false });
  });
});

describe('差し替え口に lh がある (既定は v2 のまま)', () => {
  it("loadLightBackend('lh') は手元の AI の口を返す", () => {
    resetForTest();
    expect(loadLightBackend('lh').name).toBe('lh');
    resetForTest();
  });
});

describe('★ 12-19 シェルの箱で出来たファイル (docs/18 §4.8)', () => {
  const withFiles = (files: Array<{ name: string; data: Buffer }>, skipped: string[] = []) =>
    setup({ runLocal: async () => ({ answer: '作りました', model: 'm', refused: [], files, skippedFiles: skipped, loop: { answer: '作りました', steps: [], stopped: 'answer' } }) as never });

  it('答えの後にファイルを部屋へ出す (種類は名前の終わりから)', async () => {
    const s = withFiles([{ name: '売上.xlsx', data: Buffer.from('x') }, { name: 'グラフ.png', data: Buffer.from('y') }]);
    const sent: Array<{ name: string; mime: string }> = [];
    await processLightLH({ roomId: 'room-1', prompt: '依頼', output: { ...s.output, pushFile: async (_r, _b, name, mime) => { sent.push({ name, mime }); } } }, s.deps);
    expect(s.posts).toEqual(['作りました']);
    expect(sent).toEqual([
      { name: '売上.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      { name: 'グラフ.png', mime: 'image/png' },
    ]);
  });
  it('出せなかったファイルは一言そえる', async () => {
    const s = withFiles([{ name: 'a.txt', data: Buffer.from('x') }], ['big.bin (大きすぎる)']);
    await processLightLH({ roomId: 'room-1', prompt: '依頼', output: { ...s.output, pushFile: async () => { throw new Error('413'); } } }, s.deps);
    expect(s.posts[s.posts.length - 1]).toMatch(/出せなかったファイル: a\.txt.*big\.bin \(大きすぎる\)/s);
  });
  it('部屋に出さない呼び出し (委譲) ではファイルも出さない', async () => {
    const s = withFiles([{ name: 'a.txt', data: Buffer.from('x') }]);
    let n = 0;
    const answer = await processLightLH({ roomId: 'room-1', prompt: '依頼', suppressAutoPost: true, output: { ...s.output, pushFile: async () => { n++; } } }, s.deps);
    expect(n).toBe(0);
    expect(answer).toMatch(/a\.txt は部屋に出していません/);
  });
  it('★ 答えが空でも、出来たファイルは出す (監査 1 周目の 3)', async () => {
    const s = setup({ runLocal: async () => ({ answer: '', model: 'm', refused: [], files: [{ name: '売上.xlsx', data: Buffer.from('x') }], skippedFiles: [], loop: { answer: '', steps: [], stopped: 'max_steps' } }) as never });
    const sent: string[] = [];
    await processLightLH({ roomId: 'room-1', prompt: '依頼', output: { ...s.output, pushFile: async (_r, _b, name) => { sent.push(name); } } }, s.deps);
    expect(s.posts[0]).toMatch(/応答が取得できませんでした/);
    expect(sent).toEqual(['売上.xlsx']);
  });
});

describe('★ 12-21 envWithThink (/think: この依頼だけ考えを入れる)', () => {
  it('true/false で LH_LOCAL_THINK を上書きし、undefined なら env のまま。元の env は変えない', () => {
    const env = { LH_LOCAL_THINK: '0', X: 'x' };
    expect(envWithThink(env, true)).toEqual({ LH_LOCAL_THINK: '1', X: 'x' });
    expect(envWithThink({ LH_LOCAL_THINK: '1' }, false).LH_LOCAL_THINK).toBe('0');
    expect(envWithThink(env, undefined)).toBe(env);
    expect(env.LH_LOCAL_THINK).toBe('0');
  });
});
