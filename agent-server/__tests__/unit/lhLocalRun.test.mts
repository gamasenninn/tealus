/**
 * LH 段階 4 1 周目 — ③ をローカルのモデルで (前置き・道具の子を必ず閉じる)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newWorkspace } from '../../src/lh/shellBox.mts';
import { runLocalAnswer, localSystemPrompt, stripRequestId, localModel, localNumCtx, LOCAL_MODEL, dateNote, wordNote, checkAnswer, roomInventory, dbInventory, dbWordPlaces, calcRequirement, askOrAll, wordFixNudge, neverFound } from '../../src/lh/localRun.mts';
import { FIXED_DONE_WHEN } from '../../src/lh/stages.mts';
import type { ModelPort, ChatMessage } from '../../src/lh/modelPort.mts';
import type { Bridge } from '../../src/lh/toolBridge.mts';
import type { LoopEvent } from '../../src/lh/localLoop.mts';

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

  describe('★ 12-18 wordNote: 依頼の言葉が、読んだ投稿に出てこなければ知らせる (朝礼の動画を「夕礼の動画」として議事録にした)', () => {
    const hist = (body: string) => `{\n  "message_id": "m",\n  "type": "video",\n  "current_content": "${body}" }`;

    it('依頼の漢字・カタカナの言葉が出てこなければ書き添える (動画・議事録などの依頼の言い回しは数えない)', () => {
      const out = wordNote('ユーザーの質問: 夕礼の動画から議事録を')('get_message_edit_history', {}, hist('朝礼です。売上の方ですね'));
      expect(out).toMatch(/^\(ハーネスから: 依頼の言葉「夕礼」は、この投稿の中に出てきません/);
      expect(out).not.toMatch(/「動画」|「議事録」/);
    });

    it('出てくれば・依頼に言葉が無ければ・ほかの道具なら、そのまま', () => {
      expect(wordNote('ユーザーの質問: 朝礼の動画から議事録を')('get_message_edit_history', {}, hist('朝礼です'))).toBe(hist('朝礼です'));
      expect(wordNote('ユーザーの質問: これをまとめて')('get_message_edit_history', {}, hist('x'))).toBe(hist('x'));
      expect(wordNote('ユーザーの質問: 夕礼の動画')('search_messages', {}, hist('朝礼'))).toBe(hist('朝礼'));
    });

    it('★ 12-21 読んだ投稿ごとに、出てこなかった言葉と出てきた言葉を覚える。どれにも出てこなかった物だけが残る (監査 14 周目の 2)', () => {
      const t = { missing: new Set<string>(), found: new Set<string>() };
      const note = wordNote('ユーザーの質問: 12月16日の夕礼の動画から議事録を', t);
      note('get_message_edit_history', {}, hist('朝礼です'));
      expect(neverFound(t)).toEqual(['夕礼']);
      note('get_message_edit_history', {}, hist('夕礼を始めます'));
      expect(neverFound(t)).toEqual([]);
    });
  });

  describe('★ 12-21 wordFixNudge: 読んだ投稿のどれにも出てこなかった言葉を、答えが断らずに使っていたら書き直しを頼む (Gemma は書き添えを読み流し「12月16日の夕礼動画の議事録です」と書いた)', () => {
    it('言葉が答えにあり、断りが無ければ頼む (言葉を名指しする)', () => {
      const n = wordFixNudge(['夕礼'], '12月16日の夕礼動画の議事録です。\n### 夕礼議事録');
      expect(n?.ask).toMatch(/「夕礼」/);
      expect(n?.ask).toMatch(/見つかりませんでした/);
      expect(n?.words).toEqual(['夕礼']);
    });

    it('断っていれば・言葉を使っていなければ・言葉が無ければ頼まない', () => {
      expect(wordFixNudge(['夕礼'], '夕礼の動画は見つかりませんでした。12月16日の朝礼の動画ならあります')).toBeNull();
      expect(wordFixNudge(['夕礼'], '夕礼の動画は見当たりません')).toBeNull();
      expect(wordFixNudge(['夕礼'], '夕礼の物かは確かめられませんでした')).toBeNull();
      expect(wordFixNudge(['夕礼'], '夕礼ではなく朝礼の動画でした。議事録です')).toBeNull();   // ★ 監査 14 周目の任意 2
      expect(wordFixNudge(['夕礼'], '12月16日の動画の議事録です')).toBeNull();
      expect(wordFixNudge([], '夕礼の議事録です')).toBeNull();
    });

    it('★ 監査 14 周目の任意 1: 断りは言葉を含む文か最初の文だけで見る (議事録の「特にありません」では止めない)', () => {
      expect(wordFixNudge(['夕礼'], '12月16日の夕礼動画の議事録です。\n1. 連絡事項: 特にありません')).not.toBeNull();
    });

    it('★ 時の言葉とファイルには頼まない (投稿の中に出てこないのがふつう)', () => {
      expect(wordFixNudge(['昨日', 'ファイル'], '昨日のファイルの要約です')).toBeNull();
    });

    it('★ 監査 14 周目の 1: 書き直しは、断っているか、頼む前の半分以上の長さがあるときだけ受け取る', () => {
      const n = wordFixNudge(['夕礼'], '12月16日の夕礼動画の議事録です。1. 売上 2,246万円 2. 配送');
      expect(n?.accept('承知いたしました。書き直します。')).toBe(false);
      expect(n?.accept('夕礼の動画は見つかりませんでした。')).toBe(true);
      expect(n?.accept('12月16日の動画の議事録です。1. 売上 2,246万円 2. 配送')).toBe(true);
    });

    it('★ 監査 15 周目: 謝りだけの書き直しは受け取らない (断りは頼んだ言葉を含む文の中だけで見る)', () => {
      const n = wordFixNudge(['夕礼'], '12月16日の夕礼動画の議事録です。\n1. 売上 2,246万円・買い取り 1,851万円\n2. 今月の目標 6,000万円\n3. 配送 塩谷・名古屋\n4. 火の元注意');
      expect(n?.accept('承知いたしました。書き直します。')).toBe(false);
      expect(n?.accept('申し訳ありません。書き直します。')).toBe(false);
      expect(n?.accept('大変失礼いたしました。ご指摘のとおり違います。')).toBe(false);
      expect(n?.accept('ご指摘ありがとうございます。確認いたします。')).toBe(false);
      expect(n?.accept('「夕礼」の物は見つかりませんでした。近い物として 12月16日の朝礼の動画があります。')).toBe(true);
      expect(n?.accept('夕礼の物は無く、朝礼の動画です。')).toBe(true);   // 任意 1
    });

    it('★ 監査 15 周目の任意 2: 最初の文の「申し訳ありませんが」は断りに数えない', () => {
      expect(wordFixNudge(['夕礼'], 'ご依頼の件、申し訳ありませんが時間が掛かりました。夕礼の議事録です')).not.toBeNull();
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

  it('★ 12-21 wordNote が付いた言葉を、答えが断らずに使っていたら 1 回だけ書き直させる (wordNote が OFF なら頼まない)', async () => {
    const histSpec = { type: 'function' as const, function: { name: 'get_message_edit_history', description: 'd', parameters: { type: 'object', properties: {} } } };
    const b = () => ({ ...bridge(), specs: [histSpec], async call() { return '{ "current_content": "朝礼です。売上の方ですね" }'; } });
    const run = async (wordNoteOn: boolean) => {
      const seen: ChatMessage[][] = [];
      const replies = [{ tool_calls: [{ function: { name: 'get_message_edit_history', arguments: { message_id: 'm' } } }] }, { content: '12月16日の夕礼動画の議事録です' }, { content: '夕礼の動画は見つかりませんでした。12月16日の動画ならあります' }];
      let i = 0;
      const port: ModelPort = { model: 'm', async chat(m) { seen.push(m.map((x) => ({ ...x }))); return { message: { role: 'assistant', content: '', ...replies[Math.min(i++, replies.length - 1)] }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
      const r = await runLocalAnswer({ request: 'ユーザーの質問: 夕礼の動画から議事録を', port, openBridge: async () => b(), wordNote: wordNoteOn });
      return { r, seen };
    };
    const on = await run(true);
    expect(on.r.answer).toBe('夕礼の動画は見つかりませんでした。12月16日の動画ならあります');
    expect(on.seen[2].at(-1)?.content).toMatch(/「夕礼」/);
    expect(on.r.added).toContain('言葉の書き直し 夕礼');
    const off = await run(false);
    expect(off.r.answer).toBe('12月16日の夕礼動画の議事録です');
    expect(off.seen).toHaveLength(2);
  });

  it('★ 12-18 A: knowledge を前置きの後ろに足す', async () => {
    const seen: ChatMessage[][] = [];
    const port: ModelPort = { model: 'm', async chat(m) { seen.push(m); return { message: { role: 'assistant', content: 'a' }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    await runLocalAnswer({ request: 'q', port, openBridge: async () => bridge(), knowledge: '\n\n## 業務 DB の手引き' });
    expect(seen[0][0].content.endsWith('## 業務 DB の手引き')).toBe(true);
  });

  it('★ 12-20 スキル: 選ばれた本文を依頼の後ろ (指示の前) に足し、記録に名前を残す', async () => {
    const seen: ChatMessage[][] = [];
    const port: ModelPort = { model: 'm', async chat(m) { seen.push(m); return { message: { role: 'assistant', content: 'a' }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    const r = await runLocalAnswer({ request: '<<依頼>>', port, openBridge: async () => bridge(), skills: { block: '<<スキルの本文>>', names: ['pdf-ja'] } });
    const c = seen[0][0].content;
    expect(c.startsWith('<<依頼>><<スキルの本文>>')).toBe(true);
    expect(r.added).toContain('スキル pdf-ja');
  });

  it('★ 12-21 onEvent: 依頼に足した物を、ループの前に harness で知らせ、ループの知らせもそのまま渡す', async () => {
    const ev: LoopEvent[] = [];
    const port: ModelPort = { model: 'm', async chat() { return { message: { role: 'assistant', content: 'a' }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    await runLocalAnswer({ request: '<<依頼>>', port, openBridge: async () => bridge(), skills: { block: '<<スキル>>', names: ['pdf-ja'] }, onEvent: (e) => ev.push(e) });
    // 道具を使わずに答えるので、促し (2 回まで) も harness で出る
    expect(ev.map((e) => e.kind)).toEqual(['harness', 'call', 'reply', 'harness', 'call', 'reply', 'harness', 'call', 'reply']);
    expect(ev[0]).toEqual({ kind: 'harness', step: 0, note: '依頼に足した: スキル pdf-ja' });
    expect(ev[3]).toMatchObject({ kind: 'harness', step: 1, note: expect.stringMatching(/^促し/) });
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

describe('★ 12-18 checkAnswer: 答えを依頼の条件と突き合わせ、違えば 1 回だけ書き直す (qwen3.5 が朝礼の動画を「夕礼の動画」として議事録にした)', () => {
  const ask = 'ユーザーの質問: 夕礼の動画から議事録を';
  const read: ChatMessage[] = [{ role: 'user', content: ask }, { role: 'tool', tool_name: 'get_message_edit_history', content: '朝礼の動画の文字起こし' }, { role: 'assistant', content: '夕礼の議事録です' }];
  function port(replies: string[], seen: ChatMessage[][] = []): ModelPort {
    let i = 0;
    return { model: 'm', async chat(m, tools) { expect(tools).toEqual([]); seen.push(m); return { message: { role: 'assistant', content: replies[i++] }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
  }

  it('合っていれば答えはそのまま', async () => {
    const r = await checkAnswer({ request: ask, answer: '夕礼の議事録です', messages: read, port: port(['{"ok": true}']) });
    expect(r).toMatchObject({ answer: '夕礼の議事録です', ok: true, revised: false });
  });

  it('違えば、何が違うかを添えて道具なしで書き直させる', async () => {
    const seen: ChatMessage[][] = [];
    const r = await checkAnswer({ request: ask, answer: '夕礼の議事録です', messages: read, port: port(['考えると… {"ok": false, "problem": "読んだのは朝礼の動画"} です', '夕礼の動画は見つからない。朝礼の動画ならある'], seen) });
    expect(r).toMatchObject({ answer: '夕礼の動画は見つからない。朝礼の動画ならある', ok: false, problem: '読んだのは朝礼の動画', revised: true });
    expect(seen[0][0].content).toContain('朝礼の動画の文字起こし');   // 確かめには読んだ物を見せる
    expect(seen[0][0].content).toContain('夕礼の動画から議事録を');
    expect(seen[1].at(-1)!.content).toContain('読んだのは朝礼の動画');
  });

  it('確かめの返事が読めない・書き直しが空なら、元の答えのまま', async () => {
    expect(await checkAnswer({ request: ask, answer: 'a', messages: read, port: port(['よくわからない']) })).toMatchObject({ answer: 'a', ok: null, revised: false });
    expect(await checkAnswer({ request: ask, answer: 'a', messages: read, port: port(['{"ok":false,"problem":"p"}', '  ']) })).toMatchObject({ answer: 'a', revised: false });
  });
});

describe('★ 12-18 roomInventory: 部屋の目録 (添付のある投稿の日付・種類・頭の文) をハーネスが先に作る', () => {
  const msg = (id: string, type: string, local: string, content: string | null) => ({ id, type, content, created_at_local: `${local} (Asia/Tokyo)` });
  const raw = JSON.stringify({ messages: [
    msg('t1', 'text', '2026-12-16 11:21', '文だけ'),
    msg('v1', 'video', '2026-12-16 11:12', 'まず、売上の方ですね。昨日締めて、売上が2,246万円、買い取りが1,851万円となります。当初'),
    msg('i1', 'image', '2026-12-16 11:12', null),
    msg('f1', 'file', '2026-12-08 09:00', '見積.pdf'),
  ] });

  it('文だけの投稿は外し、古い順でなく新しい順のまま、日付・種類・ID・頭の文を 1 行ずつ', () => {
    expect(roomInventory(raw)).toEqual([
      '- [12-16 11:12 動画 id=v1] まず、売上の方ですね。昨日締めて、売上が2,246万円、買い取りが1,851万円…',
      '- [12-16 11:12 画像 id=i1] (文なし)',
      '- [12-08 09:00 ファイル id=f1] 見積.pdf',
    ]);
  });

  it('読めない・添付が無ければ空', () => {
    expect(roomInventory('エラー')).toEqual([]);
    expect(roomInventory(JSON.stringify({ messages: [msg('t1', 'text', '2026-12-16 11:21', 'a')] }))).toEqual([]);
  });

  it('runLocalAnswer(inventory) は部屋の ID で get_messages を呼び、目録を依頼の後ろに足す', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const b = { ...bridge(), async call(name: string, args: Record<string, unknown>) { calls.push({ name, args }); return raw; } };
    const seen: ChatMessage[][] = [];
    const port: ModelPort = { model: 'm', async chat(m) { seen.push(m); return { message: { role: 'assistant', content: 'a' }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    await runLocalAnswer({ request: '現在のルーム ID: R1\nユーザーの質問: q', port, openBridge: async () => b, inventory: true });
    expect(calls[0]).toEqual({ name: 'get_messages', args: { room_id: 'R1', limit: 100 } });
    expect(seen[0][0].content).toMatch(/添付のある投稿の目録[\s\S]*id=v1/);
  });
});

describe('★ 12-18 dbInventory: 社内 DB の表と列の一覧をハーネスが先に作る (どの表を見るかを当てられない)', () => {
  const ok = (results: unknown[]) => JSON.stringify({ success: true, data: { results } });
  function fakeCall(calls: Array<Record<string, unknown>>) {
    return async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, ...args });
      if (args.object_type === 'table') return ok([{ name: 'T1', schema: 's' }]);
      if (args.object_type === 'view') return ok([{ name: 'V_在庫', schema: 's' }]);
      if (args.object_type === 'column') return ok(args.table === 'T1' ? [{ name: 'a' }, { name: 'b' }] : [{ name: 'コード' }, { name: '在庫数量' }]);
      return 'エラー';
    };
  }

  it('表とビューごとに「名前: 列, 列」の 1 行', async () => {
    const calls: Array<Record<string, unknown>> = [];
    expect(await dbInventory(fakeCall(calls))).toEqual(['- s.T1 (表): a, b', '- s.V_在庫 (ビュー): コード, 在庫数量']);
    expect(calls.filter((c) => c.object_type === 'column').map((c) => c.table)).toEqual(['T1', 'V_在庫']);
  });

  it('読めなければ空・道具が投げても空', async () => {
    expect(await dbInventory(async () => 'エラー')).toEqual([]);
    expect(await dbInventory(async () => { throw new Error('x'); })).toEqual([]);
  });
});

describe('★ 12-18 dbWordPlaces: 依頼の言葉が、DB のどの表・列に何件あるかをハーネスが数える (表を見当で選ぶ)', () => {
  const objects = [{ schema: 's', name: 'M', kind: '表', cols: ['商品名', '日付'] }, { schema: 's', name: 'G', kind: '表', cols: ['売約商品'] }];
  function fakeSql(sqls: string[]) {
    return async (_n: string, a: Record<string, unknown>) => {
      const sql = String(a.sql); sqls.push(sql);
      const row = sql.includes('`s`.`M`') ? { c0: sql.includes('シバウラ') ? 535 : 0, c1: 0 } : { c0: 0 };
      return JSON.stringify({ success: true, data: { statements: [{ rows: [row] }] } });
    };
  }

  it('言葉ごとに、出てくる所 (表.列 と件数) を並べ、どこにも無ければそう書く', async () => {
    const sqls: string[] = [];
    expect(await dbWordPlaces(fakeSql(sqls), objects, ['シバウラ', '入荷日'])).toEqual([
      '- 「シバウラ」: s.M.商品名 (535 件)',
      '- 「入荷日」: どの表の値にも出てこない',
    ]);
    expect(sqls[0]).toBe("SELECT SUM(CAST(`商品名` AS CHAR) LIKE '%シバウラ%') AS c0, SUM(CAST(`日付` AS CHAR) LIKE '%シバウラ%') AS c1 FROM `s`.`M`");
  });

  it('★ 橋が結果の頭に足す「(ハーネスから: 結果は N 行…)」があっても読める (q9・q10 はこれで黙って 0 件だった)', async () => {
    const inner = fakeSql([]);
    const prefixed = async (n: string, a: Record<string, unknown>) => `(ハーネスから: 結果は 1 行。数を答えるときはこの行数を使うこと)
${await inner(n, a)}`;
    expect(await dbWordPlaces(prefixed, objects, ['シバウラ'])).toEqual(['- 「シバウラ」: s.M.商品名 (535 件)']);
  });

  it('言葉が無ければ呼ばない・SQL が失敗した表は飛ばす', async () => {
    const sqls: string[] = [];
    expect(await dbWordPlaces(fakeSql(sqls), objects, [])).toEqual([]);
    expect(sqls).toEqual([]);
    expect(await dbWordPlaces(async () => 'エラー: x', objects, ['a'])).toEqual(['- 「a」: どの表の値にも出てこない']);
  });
});

describe('★ 12-19 シェルの箱 (run_python) を ③ に渡す', () => {
  it('道具があるときだけ、ファイル作りの 1 行を指示に足す', () => {
    expect(localSystemPrompt(new Date(), ['run_python'])).toMatch(/run_python/);
    expect(localSystemPrompt(new Date(), ['list_rooms'])).not.toMatch(/run_python/);
  });
});

describe('★ 12-19 runLocalAnswer の shell', () => {
  const port: ModelPort = { model: 'm', async chat() { return { message: { role: 'assistant', content: 'a' }, model: 'm', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
  it('shell を渡したときだけ run_python を見せる', async () => {
    const off = await runLocalAnswer({ request: 'q', port, openBridge: async () => bridge() });
    expect(off.shown).not.toContain('run_python');
    const on = await runLocalAnswer({ request: 'q', port, openBridge: async () => bridge(), shell: { ws: newWorkspace(fs.mkdtempSync(path.join(os.tmpdir(), 'lhrun-'))) } });
    expect(on.shown).toContain('run_python');
  });
});

describe('★ 12-19 計算の促しはファイル作りでは出さない (箱の Python が計算する。促すと答えが「calculate を使わず暗算しました」の詫びで始まった 3/3)', () => {
  it('ファイルの種類がある依頼で、箱があるときは促さない', () => {
    expect(calcRequirement('ユーザーの質問: 売上を表 (xlsx) にして合計も', true, true)).toBeUndefined();
    expect(calcRequirement('ユーザーの質問: 売上を表 (xlsx) にして合計も', true, false)).toBeDefined();
    expect(calcRequirement('ユーザーの質問: 合計はいくら', true, true)).toBeDefined();
  });
});

describe("★ 12-19 askOrAll: 何行にもわたる依頼は、ユーザーの質問: から最後までを依頼とする (2 行目からの種類・式の指定を落としていた)", () => {
  test("質問の後ろの行も含める・質問が無ければ全体", () => {
    const NL = String.fromCharCode(10);
    const req = ['前置き', 'ユーザーの質問: 次の売上を集計して', '日付,金額', '2026-10-03,120000', '合計は式で xlsx に'].join(NL);
    expect(askOrAll(req)).toBe([' 次の売上を集計して', '日付,金額', '2026-10-03,120000', '合計は式で xlsx に'].join(NL));
    expect(askOrAll(['素の依頼', '2 行目'].join(NL))).toBe(['素の依頼', '2 行目'].join(NL));
  });
  test("資料の中に「ユーザーの質問:」があっても、最後のものから", () => {
    const NL = String.fromCharCode(10);
    expect(askOrAll(['ユーザーの質問: 古い', '資料', 'ユーザーの質問: 新しい', '続き'].join(NL))).toBe([' 新しい', '続き'].join(NL));
  });
});
