/**
 * LH 段階 4 1 周目 — ③ をローカルのモデルで (前置き・道具の子を必ず閉じる)
 */
import { runLocalAnswer, localSystemPrompt, stripRequestId, localModel, LOCAL_MODEL } from '../../src/lh/localRun.mts';
import { FIXED_DONE_WHEN } from '../../src/lh/stages.mts';
import type { ModelPort, ChatMessage } from '../../src/lh/modelPort.mts';
import type { Bridge } from '../../src/lh/toolBridge.mts';

function bridge(): Bridge & { closed: boolean } {
  const b = { closed: false, specs: [], refused: [] as string[], async call() { return ''; }, async close() { b.closed = true; } };
  return b;
}

describe('localSystemPrompt', () => {
  it('今日の日付・前提の決まり (案 A と同じ文)・画像は見られない・全文は get_message_edit_history', () => {
    const p = localSystemPrompt(new Date('2026-12-18T03:00:00Z'));
    expect(p).toContain('2026-12-18');
    for (const c of FIXED_DONE_WHEN) expect(p).toContain(c);
    expect(p).toMatch(/画像の中身は見られない/);
    expect(p).toContain('get_message_edit_history');
    expect(p).not.toContain('mcp__');   // Codex の道具の呼び方を持ち込まない
    expect(p).not.toContain('transcribe_media');
  });
});

describe('localSystemPrompt と DB の道具 (12-18 local 3 回目)', () => {
  it('execute_sql があるときだけ、社内 DB は道具で読めると書く', () => {
    expect(localSystemPrompt(new Date(), ['search_messages'])).not.toContain('execute_sql');
    expect(localSystemPrompt(new Date(), ['search_messages', 'execute_sql', 'search_objects'])).toMatch(/社内 DB.*execute_sql/);
  });
});

describe('stripRequestId (12-18 local 2 回目: 依頼の ID を読む投稿と取り違えた)', () => {
  it('直近の一覧の「★今回の依頼」の行からも依頼の ID を外す (ほかの行の ID は残す)', () => {
    const req = '- [12-18 12:46 G id=lh-run-1 ★今回の依頼] @アシスタント 依頼\n- [12-16 11:21 C id=8d2e4967-0eaf] 前の投稿';
    expect(stripRequestId(req)).toBe('- [12-18 12:46 G ★今回の依頼] @アシスタント 依頼\n- [12-16 11:21 C id=8d2e4967-0eaf] 前の投稿');
  });

  it('★ LH_LOCAL_MODEL でモデルを替えられる (空なら既定)', () => {
    expect(localModel({})).toBe(LOCAL_MODEL);
    expect(localModel({ LH_LOCAL_MODEL: ' ' })).toBe(LOCAL_MODEL);
    expect(localModel({ LH_LOCAL_MODEL: 'qwen3.5:9b' })).toBe('qwen3.5:9b');
  });

  it('依頼の投稿 ID だけを外し、ほかは変えない', () => {
    const req = '現在のルーム ID: r1\n依頼した人: 「G」、依頼の投稿 ID: lh-run-20261218-122157、投稿時刻: 2026-12-18 12:21 (日本時間)。「私」はこの人\n本文';
    expect(stripRequestId(req)).toBe('現在のルーム ID: r1\n依頼した人: 「G」、投稿時刻: 2026-12-18 12:21 (日本時間)。「私」はこの人\n本文');
  });
});

describe('runLocalAnswer', () => {
  it('前置き + 依頼でループを回し、答えを返し、道具の子を閉じる', async () => {
    const seen: ChatMessage[][] = [];
    const port: ModelPort = { model: 'gemma4:e4b', async chat(m) { seen.push(m); return { message: { role: 'assistant', content: '答え' }, model: 'gemma4:e4b', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    const b = bridge();
    const r = await runLocalAnswer({ request: '<<依頼>>', port, openBridge: async () => b, date: new Date('2026-12-18T03:00:00Z') });
    expect(r).toMatchObject({ answer: '答え', model: 'gemma4:e4b', refused: [] });
    // ★ 12-18: 指示は依頼の後ろ (同じ user の文)。system の役は使わない
    expect(seen[0][0].role).toBe('user');
    expect(seen[0][0].content.startsWith('<<依頼>>')).toBe(true);
    expect(seen[0][0].content).toContain('2026-12-18');
    expect(b.closed).toBe(true);
  });

  it('★ 12-18 A: knowledge を前置きの後ろに足す', async () => {
    const seen: ChatMessage[][] = [];
    const port: ModelPort = { model: 'm', async chat(m) { seen.push(m); return { message: { role: 'assistant', content: 'a' }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    await runLocalAnswer({ request: 'q', port, openBridge: async () => bridge(), knowledge: '\n\n## 業務 DB の手引き' });
    expect(seen[0][0].content.endsWith('## 業務 DB の手引き')).toBe(true);
  });

  it('★ モデルの口が投げても道具の子は閉じる', async () => {
    const port: ModelPort = { model: 'm', async chat() { throw new Error('落ちた'); } };
    const b = bridge();
    const r = await runLocalAnswer({ request: 'q', port, openBridge: async () => b });
    expect(r.answer).toBeNull();
    expect(r.loop.stopped).toBe('error');
    expect(b.closed).toBe(true);
  });
});
