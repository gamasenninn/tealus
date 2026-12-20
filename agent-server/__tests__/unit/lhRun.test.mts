/**
 * LH 段階 0 (docs/18 §7 の 0) — CLI の run: 今の v2 を試験の部屋で 1 回流し、答えと記録を手元に残す。
 * ★ 守り (どれか 1 つでも欠けたら走らない):
 *   - 鍵の口から頼んだ人の「書かない鍵」(中継の URL) をもらえなければ走らない (自分で鍵を作ると絞らない口に落ちる、docs/18 §4.7)
 *   - --as の人がその部屋のメンバーでなければ走らない (入口はアシスタントの口座で直近を読むので、確かめないと #564 を回り込める)
 *   - v2 には noWrite (read-only・シェル止め)・出口 (部屋に出さない)・記録の移し先 (本番の部屋の置き場に混ぜない) を必ず渡す
 * ★ 依頼文は本番と同じ部品 (assembleLightRequest) で作る (写しを作らない)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../src/lib/logger.mts', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { parseRunArgs, runOnce, type RunDeps } from '../../src/lh/run.mts';
import { currentRequester } from '../../src/lib/requesterContext.mts';

const ROOM = 'aaaaaaaa-1111-4111-8111-111111111111';
const AS = 'bbbbbbbb-2222-4222-8222-222222222222';

describe('引数', () => {
  it('部屋・頼んだ人・依頼文を読む', () => {
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--as-name', '試験A', '今日は何日?'])).toEqual({ room: ROOM, as: AS, asName: '試験A', prompt: '今日は何日?' });
  });
  it('★ --as が無ければ走らない (頼んだ人に絞れない)', () => {
    expect(parseRunArgs(['--room', ROOM, '今日は何日?'])).toEqual({ error: expect.stringMatching(/--as/) });
  });
  it('★ 12-16 --until <投稿 ID>: 直近をその投稿までにする (問題の束の材料が 1 つの試験の部屋に並ぶため)', () => {
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--until', 'mmmm', '↑これをスライドにして'])).toEqual({ room: ROOM, as: AS, asName: '試験', until: 'mmmm', prompt: '↑これをスライドにして' });
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--until'])).toEqual({ error: expect.stringMatching(/--until/) });
  });
  it('★ 12-16 --tools-from <部屋>: その部屋の道具を借りる', () => {
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--tools-from', 'rrrr', 'q'])).toEqual({ room: ROOM, as: AS, asName: '試験', toolsFrom: 'rrrr', prompt: 'q' });
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--tools-from'])).toEqual({ error: expect.stringMatching(/--tools-from/) });
  });
  it('--room・依頼文が無ければ走らない', () => {
    expect(parseRunArgs(['--as', AS, 'q'])).toEqual({ error: expect.stringMatching(/--room/) });
    expect(parseRunArgs(['--room', ROOM, '--as', AS])).toEqual({ error: expect.stringMatching(/依頼文/) });
  });
});

describe('runOnce', () => {
  let root: string;
  let ws: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lhrun-'));
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lhws-'));
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(ws, { recursive: true, force: true }); });

  const deps = (over: Partial<RunDeps> = {}) => {
    const calls: { process?: any; requesterInside?: string | null; assemble?: any } = {};
    const d: RunDeps = {
      fetchKey: async () => ({ url: 'http://127.0.0.1:4000/tealus-scoped/KEY' }),
      isRoomMember: async () => true,
      workspacePathFor: () => path.join(ws, 'agent', ROOM),
      assemble: async (a) => { calls.assemble = a; return { prompt: '<<依頼文>>', knowledge: false, dbKnowledge: false }; },
      processLight: async (a) => {
        calls.process = a;
        calls.requesterInside = currentRequester();
        await a.output!.pushStatus(a.roomId, 'thinking', '考え中...');
        await a.output!.pushMessage(a.roomId, '答えです');
        return '答えです';
      },
      warm: async () => {},
      stripMention: async (t) => t,
      loadRoomTools: () => ({}),
      ask: () => async () => { throw new Error('ask は --stages のときだけ'); },
      cancelRun: () => {},
      recordRoot: root,
      now: () => new Date('2026-12-15T09:30:00.000Z'),
      ...over,
    };
    return { d, calls };
  };
  const args = { room: ROOM, as: AS, asName: '試験A', prompt: '今日は何日?' };

  it('★ 鍵がもらえなければ走らない (v2 を呼ばない)', async () => {
    const { d, calls } = deps({ fetchKey: async () => { throw new Error('404'); } });
    await expect(runOnce(args, d)).rejects.toThrow(/鍵/);
    expect(calls.process).toBeUndefined();
  });

  it('★ 12-20: 鍵の口には本人のログインの鍵を添え、手元の AI の印は --local のときだけ頼む', async () => {
    const seen: unknown[] = [];
    const fetchKey: RunDeps['fetchKey'] = async (id, o) => { seen.push([id, o]); return { url: 'http://127.0.0.1:4000/tealus-scoped/KEY' }; };
    const local = { answer: 'A', loop: { answer: 'A', stopped: 'answer', steps: [], messages: [] }, model: 'm', refused: [] } as unknown as Awaited<ReturnType<NonNullable<RunDeps['runLocal']>>>;
    await runOnce(args, deps({ fetchKey }).d);
    await runOnce({ ...args, local: true, userToken: 'JWT' }, deps({ fetchKey, runLocal: async () => local }).d);
    expect(seen).toEqual([[AS, { localRun: false }], [AS, { userToken: 'JWT', localRun: true }]]);
  });

  it('★ 12-21 /debug・/think: onEvent と think を手元の AI の口にそのまま渡す (無ければ渡さない)', async () => {
    const got: Array<{ onEvent: boolean; think: boolean | undefined; hasThink: boolean }> = [];
    const runLocal: RunDeps['runLocal'] = async (a) => { got.push({ onEvent: typeof a.onEvent === 'function', think: a.think, hasThink: 'think' in a }); return { answer: 'A', loop: { answer: 'A', stopped: 'answer', steps: [], messages: [] }, model: 'm', refused: [] } as unknown as Awaited<ReturnType<NonNullable<RunDeps['runLocal']>>>; };
    const r1 = await runOnce({ ...args, local: true }, deps({ runLocal }).d, { onEvent: () => undefined, think: true });
    // ★ 監査 20 周目の 2: /think で走らせた回は記録で見分けられる (渡さなかった回には書かない)。同じ時計なので記録の置き場が同じ → すぐ読む
    expect(JSON.parse(fs.readFileSync(path.join(r1.recordDir, 'meta.json'), 'utf8')).local.think).toBe(true);
    await runOnce({ ...args, local: true }, deps({ runLocal }).d, { think: false });
    const r3 = await runOnce({ ...args, local: true }, deps({ runLocal }).d);

    expect(JSON.parse(fs.readFileSync(path.join(r3.recordDir, 'meta.json'), 'utf8')).local).not.toHaveProperty('think');
    expect(got).toEqual([
      { onEvent: true, think: true, hasThink: true },
      { onEvent: false, think: false, hasThink: true },
      { onEvent: false, think: undefined, hasThink: false },
    ]);
  });

  it('★ 12-20 スキル: 部屋の ID・作業場所・人の問いを引数で渡し、記録には名前などだけを残す (本文は写さない)', async () => {
    const got: unknown[] = [];
    const skills = { used: [{ name: 'pdf-ja', scope: 'global' as const, sha256: 'h'.repeat(64), mtime: '2026-12-20T06:00:00.000Z', hits: ['pdf'] }], dropped: [], broken: [] };
    const runLocal: RunDeps['runLocal'] = async (a) => { got.push({ roomId: a.roomId, workspacePath: a.workspacePath, questions: a.questions }); return { answer: 'A', loop: { answer: 'A', stopped: 'answer', steps: [], messages: [] }, model: 'm', refused: [], skills } as unknown as Awaited<ReturnType<NonNullable<RunDeps['runLocal']>>>; };
    const r1 = await runOnce({ ...args, local: true }, deps({ runLocal }).d);
    await runOnce({ ...args, local: true }, deps({ runLocal }).d, { questions: ['前の問い', '今回'] });
    expect(got).toEqual([
      { roomId: ROOM, workspacePath: path.join(ws, 'agent', ROOM), questions: ['今日は何日?'] },
      { roomId: ROOM, workspacePath: path.join(ws, 'agent', ROOM), questions: ['前の問い', '今回'] },
    ]);
    expect(r1.skills?.used[0].name).toBe('pdf-ja');
    const meta = JSON.parse(fs.readFileSync(path.join(r1.recordDir, 'meta.json'), 'utf8'));
    expect(meta.local.skills).toEqual(skills);
  });

  it('★ --as の人が部屋のメンバーでなければ走らない', async () => {
    const { d, calls } = deps({ isRoomMember: async () => false });
    await expect(runOnce(args, d)).rejects.toThrow(/メンバー/);
    expect(calls.process).toBeUndefined();
    expect(calls.assemble).toBeUndefined();   // 直近を読む前に止まる
  });

  it('★ v2 には noWrite・出口・記録の移し先・鍵の口の URL を渡し、頼んだ人として走らせる', async () => {
    const { d, calls } = deps();
    const r = await runOnce(args, d);
    expect(calls.process).toMatchObject({
      roomId: ROOM, prompt: '<<依頼文>>', workspacePath: path.join(ws, 'agent', ROOM),
      knowledge: false, dbKnowledge: false, noWrite: true, suppressAutoPost: false,
      tealusApiUrl: 'http://127.0.0.1:4000/tealus-scoped/KEY',
    });
    expect(calls.process.output).toBeDefined();
    expect(calls.process.rolloutDir).toBe(r.recordDir);
    expect(r.recordDir.startsWith(path.join(root, 'runs'))).toBe(true);
    // ★ 12-16: 記録の名前は日本時間 (09:30Z = 18:30 JST)。前は UTC で、夜の試しが前の日の名前に見えた
    expect(path.basename(r.recordDir)).toBe(`20261215-183000-${ROOM.slice(0, 8)}`);
    expect(calls.requesterInside).toBe(AS);
    expect(r.answer).toBe('答えです');
  });

  it('依頼文は本番と同じ部品で作る (依頼の投稿は CLI が作った形。送り主は --as の人)', async () => {
    const { d, calls } = deps();
    await runOnce(args, d);
    expect(calls.assemble).toMatchObject({
      roomId: ROOM, userPrompt: '今日は何日?', workspacePath: path.join(ws, 'agent', ROOM),
      message: { type: 'text', content: '今日は何日?', created_at: '2026-12-15T09:30:00.000Z', sender: { id: AS, display_name: '試験A' } },
    });
  });

  it('★ 12-16 依頼文は投稿のまま受け、本番と同じく mention を外して依頼にする (投稿の形は直近の行に使う)', async () => {
    const { d, calls } = deps({ stripMention: async (t) => t.replace(/^@アシスタント\s*/, '') });
    await runOnce({ ...args, prompt: '@アシスタント 今は自動応答だっけ' }, d);
    expect(calls.assemble.userPrompt).toBe('今は自動応答だっけ');
    expect(calls.assemble.message.content).toBe('@アシスタント 今は自動応答だっけ');
  });

  it('★ --tools-from: その部屋の dbhub を読むだけの形で借りて v2 に渡し、記録に残す。秘密は記録に残さない', async () => {
    const DSN = 'mysql://u:secret@h/db';
    const { d, calls } = deps({ loadRoomTools: (room) => room === 'tools-room'
      ? { 'dbhub-mysql': { command: 'npx', args: ['-y', '@bytebase/dbhub@1.5.0', '--dsn', DSN] }, other: { command: 'x', args: [] } } as Record<string, Record<string, unknown>> : {} });
    const r = await runOnce({ ...args, toolsFrom: 'tools-room' }, d);
    const db = calls.process.extraMcpServers['dbhub-mysql'];
    expect(db.args).toContain('--config');
    expect(db.args).not.toContain(DSN);
    expect(Object.keys(calls.process.extraMcpServers)).toEqual(['dbhub-mysql']);
    const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
    expect(meta.toolsFrom).toEqual({ room: 'tools-room', borrowed: ['dbhub-mysql'], skipped: ['other'] });
    for (const f of fs.readdirSync(r.recordDir)) if (fs.statSync(path.join(r.recordDir, f)).isFile()) expect(fs.readFileSync(path.join(r.recordDir, f), 'utf8')).not.toContain('secret');
  });

  it('★ --tools-from で 1 つも借りられなければ走らない (道具なしで走ると「つながっていない」の答えを測ってしまう)', async () => {
    const { d, calls } = deps({ loadRoomTools: () => ({ other: { command: 'x', args: [] } }) });
    await expect(runOnce({ ...args, toolsFrom: 'tools-room' }, d)).rejects.toThrow(/借り/);
    expect(calls.process).toBeUndefined();
  });

  it('--tools-from が無ければ道具を足さない (今までどおり)', async () => {
    const { d, calls } = deps();
    await runOnce(args, d);
    expect(calls.process).not.toHaveProperty('extraMcpServers');
  });

  it('★ --until は直近の区切りとして組み立てに渡し、記録にも残す。無ければ渡さない (本番と同じ)', async () => {
    const a = deps();
    const ra = await runOnce({ ...args, until: 'mmmm' }, a.d);
    expect(a.calls.assemble.recentUntil).toBe('mmmm');
    expect(JSON.parse(fs.readFileSync(path.join(ra.recordDir, 'meta.json'), 'utf8')).until).toBe('mmmm');
    const b = deps();
    const r = await runOnce(args, b.d);
    expect(b.calls.assemble).not.toHaveProperty('recentUntil');
    expect(JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'))).not.toHaveProperty('until');
  });

  it('作業場所のフォルダが無ければ作る (文脈の取得を通さないので、新しい試験の部屋には無い)', async () => {
    const { d } = deps();
    await runOnce(args, d);
    expect(fs.existsSync(path.join(ws, 'agent', ROOM))).toBe(true);
  });

  it('記録: 依頼文・答え・部屋に出るはずだったもの・設定を残す', async () => {
    const { d } = deps();
    const r = await runOnce(args, d);
    expect(fs.readFileSync(path.join(r.recordDir, 'request.md'), 'utf8')).toBe('<<依頼文>>');
    expect(fs.readFileSync(path.join(r.recordDir, 'answer.md'), 'utf8')).toBe('答えです');
    const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ room: ROOM, as: AS, knowledge: false, dbKnowledge: false, noWrite: true });
    expect(meta.posts).toEqual([{ kind: 'status', status: 'thinking', message: '考え中...' }, { kind: 'message', content: '答えです' }]);
    expect(typeof meta.seconds).toBe('number');
  });
  it('★ 12-16 --no-apps: v2 に noApps を渡し meta に残す。無ければ渡さない (本番と同じ)', async () => {
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--no-apps', 'x'])).toMatchObject({ noApps: true });
    const { d, calls } = deps();
    const r = await runOnce({ ...args, noApps: true }, d);
    expect(calls.process.noApps).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8')).noApps).toBe(true);
    const b = deps();
    await runOnce(args, b.d);
    expect(b.calls.process).not.toHaveProperty('noApps');
  });

  it('★ 12-16 --stages を読む (段階 2)', () => {
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--stages', 'x'])).toMatchObject({ stages: true, prompt: 'x' });
    expect(parseRunArgs(['--room', ROOM, '--as', AS, 'x'])).not.toHaveProperty('stages');
  });

  it('★ --stages: ① 見立て → ③ (v2 は文を受け取るだけ) → ④ 確かめ。部屋に出るのは最後の答え 1 つ・stages.jsonl を残す', async () => {
    const asks: string[] = [];
    const { d, calls } = deps({
      ask: (wd) => async (prompt) => {
        asks.push(prompt);
        expect(wd).toContain('runs');   // 記録のフォルダで動かす (作業場所の AGENTS.md などを読ませない)
        return prompt.includes('見立て')
          ? { text: JSON.stringify({ reading: 'URL を読んで要点', needs_clarification: false, clarification_reason: '', done_when: ['要点を書く'], steps: '1' }), usage: { input: 10, cached: 0, output: 5 } }
          : { text: JSON.stringify({ done: true, missing: [] }), usage: null };
      },
      processLight: async (a) => { calls.process = a; await a.output!.pushStatus(a.roomId, 'thinking', '考え中...'); await a.output!.pushStatus(a.roomId, 'searching', '検索中...'); return '要点です'; },
    });
    const r = await runOnce({ ...args, stages: true }, d);
    expect(asks).toHaveLength(2);
    expect(asks[1]).toContain('- 検索中...');   // ③ が使った道具が ④ に渡る (考え中は数えない)
    expect(asks[1]).not.toContain('- 考え中...');
    expect(calls.process.suppressAutoPost).toBe(true);
    expect(calls.process.prompt.startsWith('<<依頼文>>')).toBe(true);   // 前は変えない
    expect(calls.process.prompt).toContain('URL を読んで要点');
    expect(r.answer).toBe('要点です');
    expect(r.posts.filter((p) => p.kind === 'message')).toEqual([{ kind: 'message', content: '要点です' }]);
    const lines = fs.readFileSync(path.join(r.recordDir, 'stages.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.stage)).toEqual(['assess', 'run', 'check']);
    const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
    expect(meta.stages.map((l: { stage: string }) => l.stage)).toEqual(['assess', 'run', 'check']);
  });

  it('★ 12-17 (§7.0.1 の 2): ③ の道具の名前と成否を meta.json の tools に残す (何回目の ③ か付き)。段なしでも残す', async () => {
    const { d } = deps({
      processLight: async (a) => {
        a.output!.onToolResult!({ kind: 'mcp', name: 'tealus.get_messages', ok: true });
        a.output!.onToolResult!({ kind: 'mcp', name: 'dbhub.execute_sql', ok: false });
        return '答えです';
      },
    });
    const r = await runOnce(args, d);
    const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
    expect(meta.tools).toEqual([
      { run: 1, kind: 'mcp', name: 'tealus.get_messages', ok: true },
      { run: 1, kind: 'mcp', name: 'dbhub.execute_sql', ok: false },
    ]);
  });

  it('★ 12-17 --stages で ③ を作り直したら、2 回目の道具は run: 2 になる', async () => {
    let checks = 0;
    const { d } = deps({
      ask: () => async (prompt) => prompt.includes('見立て')
        ? { text: JSON.stringify({ reading: 'r', needs_clarification: false, clarification_reason: '', done_when: ['x'], steps: '1' }), usage: null }
        : { text: JSON.stringify(++checks === 1 ? { done: false, missing: ['y'] } : { done: true, missing: [] }), usage: null },
      processLight: async (a) => { a.output!.onToolResult!({ kind: 'mcp', name: 'tealus.search_messages', ok: true }); return '答え'; },
    });
    const r = await runOnce({ ...args, stages: true }, d);
    const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
    expect(meta.tools.map((t: { run: number }) => t.run)).toEqual([1, 2]);
  });

  it('★ 12-18 案 A: --no-assess は --stages を含み、① を呼ばない。meta.json に noAssess を残す', async () => {
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--no-assess', 'x'])).toMatchObject({ stages: true, noAssess: true, prompt: 'x' });
    expect(parseRunArgs(['--room', ROOM, '--as', AS, '--stages', 'x'])).not.toHaveProperty('noAssess');
    const asks: string[] = [];
    const { d, calls } = deps({
      ask: () => async (prompt) => { asks.push(prompt); return { text: JSON.stringify({ done: true, missing: [] }), usage: null }; },
      processLight: async (a) => { calls.process = a; return '答えです'; },
    });
    const r = await runOnce({ ...args, stages: true, noAssess: true }, d);
    expect(asks).toHaveLength(1);
    expect(asks[0]).not.toContain('「見立て」係');
    expect(calls.process.prompt.startsWith('<<依頼文>>')).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
    expect(meta.noAssess).toBe(true);
    expect(meta.stages.map((l: { stage: string }) => l.stage)).toEqual(['run', 'check']);
  });

  describe('★ 12-18 段階 4 1 周目: --local (③ をローカルのモデルで)', () => {
    it('--local を読む。--stages / --no-assess とは一緒に使えない', () => {
      expect(parseRunArgs(['--room', ROOM, '--as', AS, '--local', 'x'])).toMatchObject({ local: true, prompt: 'x' });
      expect(parseRunArgs(['--room', ROOM, '--as', AS, '--local', '--stages', 'x'])).toEqual({ error: expect.stringMatching(/--local/) });
      expect(parseRunArgs(['--room', ROOM, '--as', AS, '--no-assess', '--local', 'x'])).toEqual({ error: expect.stringMatching(/--local/) });
    });

    it('v2 (processLight) を呼ばず runLocal に、鍵の URL・組み立てた依頼・借りた道具を渡す。答えは出口へ・meta.json に local', async () => {
      const got: Array<Record<string, unknown>> = [];
      let v2 = false;
      const { d } = deps({
        processLight: async () => { v2 = true; return 'v2'; },
        runLocal: async (a) => {
          got.push(a as unknown as Record<string, unknown>);
          return {
            answer: 'ローカルの答え', model: 'gemma4:e4b', refused: ['send_message'],
            loop: { answer: 'ローカルの答え', stopped: 'answer', steps: [{ step: 1, seconds: 1.5, promptTokens: 900, outputTokens: 30, truncatedSuspect: false, tools: [{ name: 'list_rooms', ok: true, chars: 10, args: {} }] }] },
          };
        },
      });
      const r = await runOnce({ ...args, local: true }, d);
      expect(v2).toBe(false);
      expect(got[0]).toMatchObject({ request: '<<依頼文>>', keyUrl: 'http://127.0.0.1:4000/tealus-scoped/KEY', borrowed: {}, dbKnowledge: false });
      expect(r.answer).toBe('ローカルの答え');
      expect(r.posts).toEqual([{ kind: 'message', content: 'ローカルの答え' }]);
      const meta = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'meta.json'), 'utf8'));
      expect(meta.local).toMatchObject({ model: 'gemma4:e4b', stopped: 'answer', refused: ['send_message'], maxPromptTokens: 900, truncatedSuspect: false });
      expect(meta.local.steps).toHaveLength(1);
      expect(meta.tools).toEqual([{ run: 1, kind: 'local', name: 'list_rooms', ok: true }]);
    });

    it('★ 鍵の取得とメンバーの確かめは --local でも先 (別の入口を作らない、fable A7)', async () => {
      let called = false;
      const { d } = deps({ isRoomMember: async () => false, runLocal: async () => { called = true; throw new Error('呼ばれない'); } });
      await expect(runOnce({ ...args, local: true }, d)).rejects.toThrow(/メンバーではない/);
      expect(called).toBe(false);
    });
  });

  it('--stages が無ければ ask を呼ばない (段階 0 の動きのまま)', async () => {
    const { d } = deps();
    const r = await runOnce(args, d);
    expect(r.answer).toBe('答えです');
    expect(fs.existsSync(path.join(r.recordDir, 'stages.jsonl'))).toBe(false);
  });

  it('★ 12-16 --stages: ③ が枠を過ぎたら止める (cancelRun)・答えの代わりに「時間内に終わらなかった」を出口へ', async () => {
    let release: (v: string | null) => void = () => {};
    const cancelled: string[] = [];
    const { d } = deps({
      ask: () => async () => ({ text: JSON.stringify({ reading: 'r', needs_clarification: false, clarification_reason: '', done_when: ['a'], steps: '0' }), usage: null }),
      processLight: () => new Promise((res) => { release = res; }),
      cancelRun: (room) => { cancelled.push(room); release(null); },
      stageLimits: { lightMs: 50, heavyMs: 50, unknownMs: 50, stageMs: 1000, checkMs: 0, reserveMs: 0 },
    });
    const r = await runOnce({ ...args, stages: true }, d);
    expect(cancelled).toEqual([ROOM]);
    expect(r.answer).toBeNull();
    expect(r.posts.filter((p) => p.kind === 'message')).toEqual([{ kind: 'message', content: expect.stringMatching(/時間内に終わらなかった/) }]);
    const lines = fs.readFileSync(path.join(r.recordDir, 'stages.jsonl'), 'utf8');
    expect(lines).toMatch(/時間切れで止めた/);
  });
});
