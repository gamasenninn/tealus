/**
 * LH 段階 4 — 自前のループ: モデル → 道具 → 結果 → モデル … をハーネスが回す (docs/18 §2・§4.3)。
 * ★ 手数と秒数に上限。尽きたら道具なしで「ここまでで分かったことで答えて」を 1 回だけ
 * ★ 道具の結果は長ければ切る・知らない道具は呼ばずにそう返す
 */
import { runLocalLoop, type LoopTools, type LoopEvent } from '../../src/lh/localLoop.mts';
import type { ChatMessage, ChatResult, ModelPort, ToolSpec } from '../../src/lh/modelPort.mts';

function clock() { let t = 0; return { now: () => t, advance: (ms: number) => { t += ms; } }; }

function scripted(replies: Array<Partial<ChatMessage>>, seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [], c?: ReturnType<typeof clock>, stepMs = 0): ModelPort {
  let i = 0;
  return {
    model: 'fake',
    async chat(messages, tools, timeoutMs): Promise<ChatResult> {
      seen.push({ messages: messages.map((m) => ({ ...m })), tools, timeoutMs });
      c?.advance(stepMs);
      const r = replies[Math.min(i++, replies.length - 1)];
      return { message: { role: 'assistant', content: '', ...r }, model: 'fake', promptTokens: 10, outputTokens: 2, seconds: stepMs / 1000, truncatedSuspect: false };
    },
  };
}

const spec: ToolSpec = { type: 'function', function: { name: 'list_rooms', description: '部屋の一覧', parameters: { type: 'object', properties: {} } } };
function tools(results: Record<string, string> = { list_rooms: '部屋A, 部屋B' }, calls: Array<{ name: string; args: unknown }> = []): LoopTools {
  return {
    specs: [spec],
    async call(name, args) {
      calls.push({ name, args });
      if (name === 'boom') throw new Error('壊れた');
      return results[name] ?? '';
    },
  };
}

describe('runLocalLoop', () => {
  it('道具を呼ばずに答えたら、その答えで終わり (1 手)', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const r = await runLocalLoop({ system: '<<指示>>', request: '<<依頼>>', port: scripted([{ content: '答えです' }], seen), tools: tools(), now: clock().now });
    expect(r.answer).toBe('答えです');
    expect(r.stopped).toBe('answer');
    expect(seen[0].messages).toEqual([{ role: 'system', content: '<<指示>>' }, { role: 'user', content: '<<依頼>>' }]);
    expect(seen[0].tools).toEqual([spec]);
    expect(r.steps).toHaveLength(1);
  });

  it('道具を呼んだら結果を role:tool で返し、次の手で答える', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const calls: Array<{ name: string; args: unknown }> = [];
    const r = await runLocalLoop({
      system: 's', request: 'q',
      port: scripted([{ tool_calls: [{ function: { name: 'list_rooms', arguments: { limit: 5 } } }] }, { content: '部屋は A と B' }], seen),
      tools: tools(undefined, calls), now: clock().now,
    });
    expect(calls).toEqual([{ name: 'list_rooms', args: { limit: 5 } }]);
    expect(seen[1].messages.slice(2)).toEqual([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_rooms', arguments: { limit: 5 } } }] },
      { role: 'tool', tool_name: 'list_rooms', content: '部屋A, 部屋B' },
    ]);
    expect(r.answer).toBe('部屋は A と B');
    expect(r.steps.map((s) => s.tools.map((t) => `${t.name}:${t.ok}`))).toEqual([['list_rooms:true'], []]);
  });

  it('★ 知らない道具は呼ばずに「その道具はありません」を返す・道具の失敗はエラーの文を返す (便は止めない)', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const calls: Array<{ name: string; args: unknown }> = [];
    const r = await runLocalLoop({
      system: 's', request: 'q',
      port: scripted([{ tool_calls: [{ function: { name: 'send_message', arguments: {} } }, { function: { name: 'boom', arguments: {} } }] }, { content: 'おわり' }], seen),
      tools: { ...tools(undefined, calls), specs: [spec, { ...spec, function: { ...spec.function, name: 'boom' } }] }, now: clock().now,
    });
    expect(calls.map((c) => c.name)).toEqual(['boom']);
    const toolMsgs = seen[1].messages.filter((m) => m.role === 'tool');
    expect(toolMsgs[0].content).toMatch(/send_message.*ありません/);
    expect(toolMsgs[1].content).toMatch(/失敗.*壊れた/);
    expect(r.steps[0].tools.map((t) => `${t.name}:${t.ok}`)).toEqual(['send_message:false', 'boom:false']);
    expect(r.answer).toBe('おわり');
  });

  it('★ 12-18 まったく同じ呼び出しのくり返しは呼ばずに「さっきと同じ」と返す (qwen3.5 が同じ検索を 6 回)', async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const call = { function: { name: 'list_rooms', arguments: { q: 'a', limit: 5 } } };
    const same = { function: { name: 'list_rooms', arguments: { limit: 5, q: 'a' } } };
    await runLocalLoop({ system: 's', request: 'r', port: scripted([{ content: '', tool_calls: [call] }, { content: '', tool_calls: [same] }, { content: '答え' }], seen), tools: tools(undefined, calls), now: clock().now });
    expect(calls).toHaveLength(1);
    expect(seen[2].messages.at(-1)!.content).toMatch(/ハーネスから.*さっきと同じ呼び出し/);
  });

  it('★ 12-20 onToolCall: 呼ぶ道具だけを呼ぶ前に知らせる (知らない道具・くり返しは知らせない)。知らせが投げても進める', async () => {
    const told: string[] = [];
    const calls: Array<{ name: string; args: unknown }> = [];
    const call = { function: { name: 'list_rooms', arguments: { q: 'a' } } };
    const r = await runLocalLoop({
      system: 's', request: 'r', now: clock().now, tools: tools(undefined, calls),
      port: scripted([{ tool_calls: [call, { function: { name: 'nope', arguments: {} } }] }, { tool_calls: [call] }, { content: '答え' }]),
      onToolCall: (name) => { told.push(`${name}:${calls.length}`); throw new Error('画面が落ちた'); },
    });
    expect(told).toEqual(['list_rooms:0']);
    expect(calls).toHaveLength(1);
    expect(r.answer).toBe('答え');
  });

  it('★ 12-18 annotate: 道具の結果にハーネスの書き添えを足せる', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    await runLocalLoop({
      system: 's', request: 'r', now: clock().now, tools: tools(),
      port: scripted([{ content: '', tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }, { content: '答え' }], seen),
      annotate: (name, _args, out) => `(注: ${name})\n${out}`,
    });
    expect(seen[1].messages.at(-1)!.content).toBe('(注: list_rooms)\n部屋A, 部屋B');
  });

  it('★ 道具の結果が長ければ切って、切ったと書く', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    await runLocalLoop({
      system: 's', request: 'q', maxToolChars: 10,
      port: scripted([{ tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }, { content: 'a' }], seen),
      tools: tools({ list_rooms: 'x'.repeat(50) }), now: clock().now,
    });
    const t = seen[1].messages.find((m) => m.role === 'tool')!;
    expect(t.content.startsWith('x'.repeat(10))).toBe(true);
    expect(t.content).toMatch(/切りました/);
  });

  it('★ 手数が尽きたら、道具なしで「ここまでで答えて」を 1 回だけ聞く', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const loopReply = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };
    const port = scripted([loopReply, loopReply, { content: 'まとめ' }], seen);
    const r = await runLocalLoop({ system: 's', request: 'q', maxSteps: 2, port, tools: tools(), now: clock().now });
    expect(seen).toHaveLength(3);
    expect(seen[2].tools).toEqual([]);
    expect(seen[2].messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringMatching(/ここまで/) });
    expect(r.answer).toBe('まとめ');
    expect(r.stopped).toBe('steps');
  });

  it('★ 秒数の枠が残り少なければ、道具なしの最後の 1 回へ。1 回ごとの時間切れは残りより長くしない', async () => {
    const c = clock();
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const loopReply = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };
    const r = await runLocalLoop({ system: 's', request: 'q', budgetMs: 100_000, finalReserveMs: 30_000, stepTimeoutMs: 60_000, firstStepTimeoutMs: 60_000, port: scripted([loopReply, loopReply, { content: 'まとめ' }], seen, c, 40_000), tools: tools(), now: c.now });
    expect(seen[0].timeoutMs).toBe(60_000);
    expect(seen[1].timeoutMs).toBe(30_000);   // 残り 60 秒から最後の分 30 秒を引く
    expect(seen[2].tools).toEqual([]);
    expect(r.stopped).toBe('time');
    expect(r.answer).toBe('まとめ');
  });

  describe('★ 12-21 最初の 1 回だけ時間切れを長く (依頼が 1.3 万トークンだと最初の読み込みだけで 50〜64 秒・12-20 に 90 秒切れが 2 回)', () => {
    it('既定: 最初の 1 回は 180 秒、2 回目からは 120 秒', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const loopReply = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };
      await runLocalLoop({ system: 's', request: 'q', port: scripted([loopReply, { content: '答え' }], seen), tools: tools(), now: clock().now });
      expect(seen[0].timeoutMs).toBe(180_000);
      expect(seen[1].timeoutMs).toBe(120_000);
    });

    it('最初の 1 回も全体の枠 (最後の分を引いた残り) より長くしない', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      await runLocalLoop({ system: 's', request: 'q', budgetMs: 150_000, finalReserveMs: 30_000, port: scripted([{ content: '答え' }], seen), tools: tools(), now: clock().now });
      expect(seen[0].timeoutMs).toBe(120_000);
    });

    it('最初の 1 回で長く掛かっても、2 回目の時間切れは残りの枠で縮む (全体 240 秒は超えない)', async () => {
      const c = clock();
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const loopReply = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };
      const r = await runLocalLoop({ system: 's', request: 'q', port: scripted([loopReply, loopReply, { content: 'まとめ' }], seen, c, 150_000), tools: tools(), now: c.now });
      expect(seen[0].timeoutMs).toBe(180_000);
      expect(seen[1].timeoutMs).toBe(60_000);   // 残り 90 秒から最後の分 30 秒を引く
      expect(r.stopped).toBe('time');
    });
  });

  describe('★ 12-21 onEvent: ループの途中をその場で知らせる (対話の CLI の /debug。小野さん「いきなり答えが出るのでデバッグできない」)', () => {
    const call = { tool_calls: [{ function: { name: 'list_rooms', arguments: { limit: 5 } } }] };

    it('聞く → 返事 → 道具 → 結果 → 聞く → 返事 の順で知らせる (待つ秒数・量・結果の頭)', async () => {
      const ev: LoopEvent[] = [];
      await runLocalLoop({ system: 's', request: 'q', port: scripted([call, { content: '部屋は A と B' }]), tools: tools(), now: clock().now, onEvent: (e) => ev.push(e) });
      expect(ev.map((e) => e.kind)).toEqual(['call', 'reply', 'tool', 'result', 'call', 'reply']);
      expect(ev[0]).toMatchObject({ kind: 'call', step: 1, timeoutMs: 180_000, final: false });
      expect(ev[1]).toMatchObject({ kind: 'reply', step: 1, promptTokens: 10, outputTokens: 2, cut: false, toolCalls: 1, text: '' });
      expect(ev[2]).toEqual({ kind: 'tool', step: 1, name: 'list_rooms', args: { limit: 5 } });
      expect(ev[3]).toEqual({ kind: 'result', step: 1, name: 'list_rooms', ok: true, chars: 8, head: '部屋A, 部屋B', images: 0 });
      expect(ev[4]).toMatchObject({ kind: 'call', step: 2, timeoutMs: 120_000 });
      expect(ev[5]).toMatchObject({ kind: 'reply', step: 2, toolCalls: 0, text: '部屋は A と B' });
    });

    it('聞くときの会話を渡す (レベル 3 でファイルに書く)。後で会話が伸びても、渡した分は変わらない', async () => {
      const ev: LoopEvent[] = [];
      await runLocalLoop({ system: '<<指示>>', request: '<<依頼>>', port: scripted([call, { content: '答え' }]), tools: tools(), now: clock().now, onEvent: (e) => ev.push(e) });
      const calls = ev.filter((e): e is Extract<LoopEvent, { kind: 'call' }> => e.kind === 'call');
      expect(calls[0].messages).toHaveLength(2);
      expect(calls[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    });

    it('ハーネスのしたこと (促し・くり返し・知らない道具・最後の「ここまでで答えて」) を harness で知らせる', async () => {
      const ev: LoopEvent[] = [];
      const same = { tool_calls: [{ function: { name: 'list_rooms', arguments: { limit: 5 } } }] };
      await runLocalLoop({
        system: 's', request: 'q', maxSteps: 4, nudge: '道具を使って', now: clock().now, tools: tools(), onEvent: (e) => ev.push(e),
        port: scripted([{ content: '知りません' }, call, same, { tool_calls: [{ function: { name: 'nope', arguments: {} } }] }, { content: 'まとめ' }]),
      });
      const notes = ev.filter((e) => e.kind === 'harness').map((e) => (e as { note: string }).note);
      expect(notes).toEqual([
        expect.stringMatching(/促し.*道具を使って/),
        expect.stringMatching(/同じ呼び出し.*list_rooms/),
        expect.stringMatching(/知らない道具.*nope/),
        expect.stringMatching(/手数.*ここまでで答えて/),
      ]);
    });

    it('上限で切れた返事・切れた呼び出しを知らせ、返事に推論 (reasoning) があれば渡す', async () => {
      const ev: LoopEvent[] = [];
      const replies: Array<Partial<ChatResult>> = [
        { message: { role: 'assistant', content: '', tool_calls: call.tool_calls }, cutByLength: true },
        { message: { role: 'assistant', content: '表の途中' }, cutByLength: true, reasoning: '17×20=340…' },
      ];
      let i = 0;
      const port: ModelPort = { model: 'fake', async chat() { return { model: 'fake', promptTokens: 1, outputTokens: 1, seconds: 1, truncatedSuspect: false, ...replies[i++] } as ChatResult; } };
      await runLocalLoop({ system: 's', request: 'q', port, tools: tools(), now: clock().now, onEvent: (e) => ev.push(e) });
      expect(ev.filter((e) => e.kind === 'reply').map((e) => (e as { cut: boolean }).cut)).toEqual([true, true]);
      expect(ev.find((e) => e.kind === 'reply' && e.step === 2)).toMatchObject({ reasoning: '17×20=340…' });
      const notes = ev.filter((e) => e.kind === 'harness').map((e) => (e as { note: string }).note);
      expect(notes).toEqual([expect.stringMatching(/呼び出し.*切れた.*list_rooms/), expect.stringMatching(/答え.*切れた/)]);
    });

    it('モデルの口が落ちたら error で知らせる・知らせが投げても進める', async () => {
      const ev: LoopEvent[] = [];
      const port: ModelPort = { model: 'fake', async chat() { throw new Error('モデルの口: 時間切れ (120 秒、fake)'); } };
      const r = await runLocalLoop({ system: 's', request: 'q', port, tools: tools(), now: clock().now, onEvent: (e) => { ev.push(e); throw new Error('画面が落ちた'); } });
      expect(r.stopped).toBe('error');
      expect(ev.map((e) => e.kind)).toEqual(['call', 'error']);
      expect(ev[1]).toMatchObject({ step: 1, message: expect.stringMatching(/時間切れ/) });
    });
  });

  describe('★ 12-21 書く長さの上限で切れた答えには、切れたと書き添える (黙って途中で終わらせない)', () => {
    function cutPort(replies: Array<{ content?: string; cut?: boolean; tool_calls?: ChatMessage['tool_calls'] }>): ModelPort {
      let i = 0;
      return {
        model: 'fake',
        async chat(): Promise<ChatResult> {
          const r = replies[Math.min(i++, replies.length - 1)];
          return { message: { role: 'assistant', content: r.content ?? '', ...(r.tool_calls ? { tool_calls: r.tool_calls } : {}) }, model: 'fake', promptTokens: 1, outputTokens: 1, seconds: 1, truncatedSuspect: false, ...(r.cut ? { cutByLength: true } : {}) };
        },
      };
    }
    const NOTE = /長くなったので.*切れています/;

    it('道具なしで答えた 1 回が切れていたら、答えの後ろに書き添え・記録にも残す', async () => {
      const r = await runLocalLoop({ system: 's', request: 'q', port: cutPort([{ content: '表の途中', cut: true }]), tools: tools(), now: clock().now });
      expect(r.answer).toMatch(/^表の途中\n\n/);
      expect(r.answer).toMatch(NOTE);
      expect(r.steps[0].cutByLength).toBe(true);
    });

    it('切れていなければ書き添えない', async () => {
      const r = await runLocalLoop({ system: 's', request: 'q', port: cutPort([{ content: '答え' }]), tools: tools(), now: clock().now });
      expect(r.answer).toBe('答え');
      expect(r.steps[0].cutByLength).toBeUndefined();
    });

    it('道具の呼び出しが上限で切れていたら呼ばずに「切れた・短く分けて」を返す (引数の JSON が途中で切れて {} で呼ぶのを防ぐ、監査 18 周目の 2)', async () => {
      const calls: Array<{ name: string; args: unknown }> = [];
      const seen: ChatMessage[][] = [];
      let i = 0;
      const replies = [{ tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }], cut: true }, { content: '答え' }];
      const port: ModelPort = { model: 'fake', async chat(messages): Promise<ChatResult> {
        seen.push(messages.map((m) => ({ ...m })));
        const r = replies[Math.min(i++, replies.length - 1)];
        return { message: { role: 'assistant', content: r.content ?? '', ...(r.tool_calls ? { tool_calls: r.tool_calls } : {}) }, model: 'fake', promptTokens: 1, outputTokens: 1, seconds: 1, truncatedSuspect: false, ...(r.cut ? { cutByLength: true } : {}) };
      } };
      const r = await runLocalLoop({ system: 's', request: 'q', port, tools: tools(undefined, calls), now: clock().now });
      expect(calls).toHaveLength(0);
      expect(seen[1].at(-1)).toMatchObject({ role: 'tool', tool_name: 'list_rooms', content: expect.stringMatching(/途中で切れ.*短く/) });
      expect(r.steps[0].tools).toEqual([{ name: 'list_rooms', ok: false, args: {}, head: 'cut' }]);
      expect(r.answer).toBe('答え');
    });

    it('最後の道具なしの 1 回 (手数切れ) が切れていても書き添える', async () => {
      const call = [{ function: { name: 'list_rooms', arguments: {} } }];
      const r = await runLocalLoop({ system: 's', request: 'q', maxSteps: 1, port: cutPort([{ tool_calls: call }, { content: 'まとめの途中', cut: true }]), tools: tools(), now: clock().now });
      expect(r.stopped).toBe('steps');
      expect(r.answer).toMatch(NOTE);
    });

    it('書き直し (answerNudge) を受け取った答えが切れていたら書き添える・頼む前の答えに戻すなら、その答えの切れ方で決める', async () => {
      const nudge = () => ({ ask: '直して', accept: (s: string) => s.startsWith('直し') });
      const a = await runLocalLoop({ system: 's', request: 'q', answerNudge: nudge, port: cutPort([{ content: '前の答え' }, { content: '直しの途中', cut: true }]), tools: tools(), now: clock().now });
      expect(a.answer).toMatch(/^直しの途中/);
      expect(a.answer).toMatch(NOTE);
      const b = await runLocalLoop({ system: 's', request: 'q', answerNudge: nudge, port: cutPort([{ content: '前の答え' }, { content: '承知しました', cut: true }]), tools: tools(), now: clock().now });
      expect(b.answer).toBe('前の答え');
    });
  });

  describe('★ 12-21 画像を添えた次の 1 回も時間切れを長く (12-21 N6: 画像 3 枚を読む 2 回目が 90 秒で切れた)', () => {
    const media: ToolSpec = { type: 'function', function: { name: 'get_message_media', description: '画像', parameters: { type: 'object', properties: {} } } };
    function imageTools(): LoopTools {
      let pending: string[] = [];
      return {
        specs: [spec, media],
        async call(name) { if (name === 'get_message_media') pending = ['b64a', 'b64b']; return name; },
        takeImages() { const t = pending; pending = []; return t; },
      };
    }
    const mediaCall = { tool_calls: [{ function: { name: 'get_message_media', arguments: { message_id: 'm1' } } }] };
    const roomsCall = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };

    it('画像が添わった次の 1 回は 180 秒、その次は 120 秒に戻る', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      await runLocalLoop({ system: 's', request: 'q', port: scripted([roomsCall, mediaCall, roomsCall, { content: '答え' }], seen), tools: imageTools(), now: clock().now });
      expect(seen.map((s) => s.timeoutMs)).toEqual([180_000, 120_000, 180_000, 120_000]);
    });

    it('画像の無い道具の次は 120 秒のまま', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      await runLocalLoop({ system: 's', request: 'q', port: scripted([roomsCall, { tool_calls: [{ function: { name: 'list_rooms', arguments: { q: 'b' } } }] }, { content: '答え' }], seen), tools: imageTools(), now: clock().now });
      expect(seen.map((s) => s.timeoutMs)).toEqual([180_000, 120_000, 120_000]);
    });

    it('画像の後でも全体の枠 (最後の分を引いた残り) より長くしない', async () => {
      const c = clock();
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      await runLocalLoop({ system: 's', request: 'q', port: scripted([mediaCall, { content: '答え' }], seen, c, 100_000), tools: imageTools(), now: c.now });
      expect(seen[1].timeoutMs).toBe(110_000);   // 残り 140 秒から最後の分 30 秒を引く
    });

    it('画像の直後に手数が尽きたら、最後の 1 回 (画像も読む) を長く待つ', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const r = await runLocalLoop({ system: 's', request: 'q', maxSteps: 1, port: scripted([mediaCall, { content: 'まとめ' }], seen), tools: imageTools(), now: clock().now });
      expect(seen[1].tools).toEqual([]);
      expect(seen[1].timeoutMs).toBe(180_000);
      expect(r.answer).toBe('まとめ');
    });

    it('画像を読み終えた後の最後の 1 回は 120 秒のまま', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      await runLocalLoop({ system: 's', request: 'q', maxSteps: 2, port: scripted([mediaCall, roomsCall, { content: 'まとめ' }], seen), tools: imageTools(), now: clock().now });
      expect(seen.map((s) => s.timeoutMs)).toEqual([180_000, 180_000, 120_000]);
    });
  });

  describe('★ 12-21 answerNudge: 答えを機械で見て、1 回だけ書き直しを頼む (終礼・夕礼のすり替え。書き添えを Gemma が読み流した)', () => {
    it('返した文があれば、答えの代わりにその文を足して続け、書き直しを答えにする (1 回だけ)', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const asked: string[] = [];
      const r = await runLocalLoop({
        system: 's', request: 'q', answerNudge: (a) => { asked.push(a); return { ask: '<<直して>>', accept: () => true }; },
        port: scripted([{ content: '前の答え' }, { content: '直した答え' }], seen), tools: tools(), now: clock().now,
      });
      expect(r.answer).toBe('直した答え');
      expect(asked).toEqual(['前の答え']);   // 2 回目の答えには聞かない
      expect(seen[1].messages.slice(-2)).toEqual([{ role: 'assistant', content: '前の答え' }, { role: 'user', content: '<<直して>>' }]);
      expect(seen[1].tools).toEqual([spec]);   // 書き直しでも道具は使える (読み直してよい)
      expect(r.steps[0].nudged).toBe(true);
      expect(r.steps[1].answerFix).toEqual({ used: 'rewrite', dropped: '前の答え' });
    });

    it('★ 監査 14 周目の 1: accept が false (「承知しました」だけ) なら前の答えを使い、捨てた書き直しを記録する', async () => {
      const r = await runLocalLoop({
        system: 's', request: 'q', answerNudge: () => ({ ask: '<<直して>>', accept: (w) => w.length > 10 }),
        port: scripted([{ content: '夕礼の議事録です。1. 売上' }, { content: '承知しました' }]), tools: tools(), now: clock().now,
      });
      expect(r.answer).toBe('夕礼の議事録です。1. 売上');
      expect(r.steps[1].answerFix).toEqual({ used: 'before', dropped: '承知しました' });
    });

    it('null なら頼まずにそのまま', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const r = await runLocalLoop({ system: 's', request: 'q', answerNudge: () => null, port: scripted([{ content: '答え' }], seen), tools: tools(), now: clock().now });
      expect(r.answer).toBe('答え');
      expect(seen).toHaveLength(1);
    });

    it('書き直しが空なら前の答えを使う (「ここまでで」の問いにしない)', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const loopReply = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };
      const r = await runLocalLoop({ system: 's', request: 'q', answerNudge: () => ({ ask: '<<直して>>', accept: () => true }), port: scripted([loopReply, { content: '前の答え' }, { content: '  ' }], seen), tools: tools(), now: clock().now });
      expect(r.answer).toBe('前の答え');
      expect(seen).toHaveLength(3);
    });

    it('書き直しの途中でモデルの口が落ちても前の答えを使う', async () => {
      let i = 0;
      const port: ModelPort = { model: 'fake', async chat() { if (i++ === 0) return { message: { role: 'assistant', content: '前の答え' }, model: 'fake', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; throw new Error('モデルの口: 時間切れ (90 秒、fake)'); } };
      const r = await runLocalLoop({ system: 's', request: 'q', answerNudge: () => ({ ask: '<<直して>>', accept: () => true }), port, tools: tools(), now: clock().now });
      expect(r.answer).toBe('前の答え');
      expect(r.error).toMatch(/時間切れ/);
    });

    it('ほかの促し (道具を呼ばずに答えた) が先。書き直しは最後の答えにだけ', async () => {
      const asked: string[] = [];
      const r = await runLocalLoop({
        system: 's', request: 'q', nudge: '<<促し>>', answerNudge: (a) => { asked.push(a); return null; },
        port: scripted([{ content: '確かめます' }, { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }, { content: '答え' }]), tools: tools(), now: clock().now,
      });
      expect(r.answer).toBe('答え');
      expect(asked).toEqual(['答え']);
    });
  });

  it('モデルの口が落ちたら answer は null・stopped は error・理由を残す', async () => {
    const port: ModelPort = { model: 'fake', async chat() { throw new Error('モデルの口: 時間切れ (60 秒、fake)'); } };
    const r = await runLocalLoop({ system: 's', request: 'q', port, tools: tools(), now: clock().now });
    expect(r.answer).toBeNull();
    expect(r.stopped).toBe('error');
    expect(r.error).toMatch(/時間切れ/);
  });

  describe('★ 12-18 道具を呼ばずに答えたら 1 回だけ促す (gemma4:e4b は「確かめます」と書いて呼ばずに止まる。温度 0 で 9 問中 0 回 → 促すと 3/3 呼んだ)', () => {
    it('まだ道具を 1 つも使っていなければ、答えの代わりに促しを足して続ける', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const r = await runLocalLoop({
        system: 's', request: 'q', nudge: '<<促し>>',
        port: scripted([{ content: '確かめます' }, { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }, { content: '答え' }], seen),
        tools: tools(), now: clock().now,
      });
      expect(seen[1].messages.slice(2)).toEqual([{ role: 'assistant', content: '確かめます' }, { role: 'user', content: '<<促し>>' }]);
      expect(r.answer).toBe('答え');
      expect(r.steps[0].nudged).toBe(true);
    });

    it('maxNudges: 2 なら 2 回まで促す', async () => {
    const r = await runLocalLoop({ system: 's', request: 'q', nudge: '<<促し>>', maxNudges: 2, port: scripted([{ content: 'a' }, { content: 'b' }, { content: 'c' }]), tools: tools(), now: clock().now });
    expect(r.answer).toBe('c');
    expect(r.steps.filter((x) => x.nudged)).toHaveLength(2);
  });

  it('促すのは 1 回だけ (2 回目も呼ばなければその答えで終わり)', async () => {
      const r = await runLocalLoop({ system: 's', request: 'q', nudge: '<<促し>>', port: scripted([{ content: 'a' }, { content: 'b' }]), tools: tools(), now: clock().now });
      expect(r.answer).toBe('b');
      expect(r.steps).toHaveLength(2);
    });

    it('道具を使ったあとの答えは促さない', async () => {
      const r = await runLocalLoop({ system: 's', request: 'q', nudge: '<<促し>>', port: scripted([{ tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }, { content: '答え' }]), tools: tools(), now: clock().now });
      expect(r.answer).toBe('答え');
      expect(r.steps).toHaveLength(2);
    });
  });

  it('★ 道具のあとに空の答えなら、道具なしで「ここまでで答えて」を 1 回', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    const r = await runLocalLoop({ system: 's', request: 'q', port: scripted([{ tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] }, { content: '' }, { content: 'まとめ' }], seen), tools: tools(), now: clock().now });
    expect(seen[2].tools).toEqual([]);
    expect(r.answer).toBe('まとめ');
    expect(r.steps.at(-1)!.final).toBe(true);
  });

  it('★ instructionsAfterRequest: 指示を system の役でなく、依頼の後ろ (同じ user の文) に置く', async () => {
    const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
    await runLocalLoop({ system: '<<指示>>', request: '<<依頼>>', instructionsAfterRequest: true, port: scripted([{ content: 'a' }], seen), tools: tools(), now: clock().now });
    expect(seen[0].messages).toEqual([{ role: 'user', content: '<<依頼>>\n\n---\n\n<<指示>>' }]);
  });

  it('空の答え (道具も無い) は null', async () => {
    const r = await runLocalLoop({ system: 's', request: 'q', port: scripted([{ content: '  ' }]), tools: tools(), now: clock().now });
    expect(r.answer).toBeNull();
  });
});
