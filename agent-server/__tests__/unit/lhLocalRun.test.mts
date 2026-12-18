/**
 * LH 段階 4 1 周目 — ③ をローカルのモデルで (前置き・道具の子を必ず閉じる)
 */
import { runLocalAnswer, localSystemPrompt, stripRequestId, localModel, localNumCtx, LOCAL_MODEL, dateNote } from '../../src/lh/localRun.mts';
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

  describe('★ 12-18 dateNote: 依頼の日付と違う日の投稿を読んだら知らせる (qwen3.5 が 12/16 の動画を 12/10 として議事録にした)', () => {
    const req = '- [12-16 11:12 C id=x] 前の投稿\n\nユーザーの質問: 12月10日の朝礼の動画から議事録を作って';
    const hist = (d: string) => `{\n  "message_id": "m",\n  "created_at_local": "${d} 11:12 (Asia/Tokyo)",\n  "current_content": "..." }`;

    it('依頼の日付と違えば書き添える', () => {
      const out = dateNote(req)('get_message_edit_history', {}, hist('2026-12-16'));
      expect(out).toMatch(/^\(ハーネスから: この投稿は 12月16日 の物です。依頼の日付 \(12月10日\) とは違います/);
      expect(out.endsWith(hist('2026-12-16'))).toBe(true);
    });

    it('同じ日なら・依頼に日付が無ければ・ほかの道具なら、そのまま', () => {
      expect(dateNote(req)('get_message_edit_history', {}, hist('2026-12-10'))).toBe(hist('2026-12-10'));
      expect(dateNote('ユーザーの質問: 朝礼の議事録')('get_message_edit_history', {}, hist('2026-12-16'))).toBe(hist('2026-12-16'));
      expect(dateNote(req)('search_messages', {}, hist('2026-12-16'))).toBe(hist('2026-12-16'));
    });

    it('依頼の日付は「ユーザーの質問」の行から取る (直近の一覧の日付は数えない)・M/D の形も読む', () => {
      expect(dateNote('- [12-16 11:12 C id=x] 12/16 の朝礼\n\nユーザーの質問: 12/9 の納品機')('get_message_edit_history', {}, hist('2026-12-16'))).toMatch(/依頼の日付 \(12月9日\)/);
    });
  });

  it('★ LH_LOCAL_MODEL でモデルを替えられる (空なら既定)', () => {
    expect(localModel({})).toBe(LOCAL_MODEL);
    expect(localModel({ LH_LOCAL_MODEL: ' ' })).toBe(LOCAL_MODEL);
    expect(localModel({ LH_LOCAL_MODEL: 'qwen3.5:9b' })).toBe('qwen3.5:9b');
  });

  it('★ LH_LOCAL_NUM_CTX で枠を替えられる (読めない・小さすぎるなら既定)', () => {
    expect(localNumCtx({})).toBe(32768);
    expect(localNumCtx({ LH_LOCAL_NUM_CTX: '16384' })).toBe(16384);
    expect(localNumCtx({ LH_LOCAL_NUM_CTX: 'x' })).toBe(32768);
    expect(localNumCtx({ LH_LOCAL_NUM_CTX: '100' })).toBe(32768);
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
