/**
 * LH 段階 4 — 自前のループ: モデル → 道具 → 結果 → モデル … をハーネスが回す (docs/18 §2・§4.3)。
 * ★ 手数と秒数に上限。尽きたら道具なしで「ここまでで分かったことで答えて」を 1 回だけ
 * ★ 道具の結果は長ければ切る・知らない道具は呼ばずにそう返す
 */
import { runLocalLoop, type LoopTools } from '../../src/lh/localLoop.mts';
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
    it('既定: 最初の 1 回は 180 秒、2 回目からは 90 秒', async () => {
      const seen: Array<{ messages: ChatMessage[]; tools: ToolSpec[]; timeoutMs: number }> = [];
      const loopReply = { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] };
      await runLocalLoop({ system: 's', request: 'q', port: scripted([loopReply, { content: '答え' }], seen), tools: tools(), now: clock().now });
      expect(seen[0].timeoutMs).toBe(180_000);
      expect(seen[1].timeoutMs).toBe(90_000);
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
