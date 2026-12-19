/**
 * LH 12-18 夜 (小野さん A) — モデルの口のもう 1 つ: OpenAI 互換の /v1/chat/completions (llama.cpp の llama-server)。
 * Ollama の口と同じ形 (ModelPort) で返す。道具の呼び出しと結果の形だけ OpenAI の決まりに直す
 * (呼び出しに id・引数は JSON の文字列・結果は tool_call_id で結ぶ)。
 */
import { makeOpenAiPort, portFromEnv, type ChatMessage } from '../../src/lh/modelPort.mts';

type Call = { url: string; body: Record<string, unknown> };

function fakeFetch(reply: (body: Record<string, unknown>) => unknown, calls: Call[] = []) {
  return (async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    return { ok: true, status: 200, json: async () => reply(body), text: async () => '' };
  }) as unknown as typeof fetch;
}

const okReply = (message: Record<string, unknown>) => ({
  choices: [{ message: { role: 'assistant', ...message } }],
  usage: { prompt_tokens: 120, completion_tokens: 30 },
});

describe('makeOpenAiPort', () => {
  it('/v1/chat/completions に model・messages・tools・temperature 0・考えを切る指定を送り、答えとトークン数を返す', async () => {
    const calls: Call[] = [];
    const port = makeOpenAiPort({ baseUrl: 'http://127.0.0.1:8090/', model: 'qwen4', numCtx: 32768, fetch: fakeFetch(() => okReply({ content: 'やあ' }), calls) });
    const tools = [{ type: 'function' as const, function: { name: 'list_rooms', description: '部屋の一覧', parameters: { type: 'object', properties: {} } } }];
    const r = await port.chat([{ role: 'user', content: 'こんにちは' }], tools, 10_000);
    expect(calls[0].url).toBe('http://127.0.0.1:8090/v1/chat/completions');
    expect(calls[0].body).toMatchObject({ model: 'qwen4', tools, temperature: 0, stream: false, chat_template_kwargs: { enable_thinking: false } });
    expect(r).toMatchObject({ message: { role: 'assistant', content: 'やあ' }, model: 'qwen4', promptTokens: 120, outputTokens: 30, truncatedSuspect: false });
  });

  it('think: true なら考えを切る指定を送らない', async () => {
    const calls: Call[] = [];
    const port = makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, think: true, fetch: fakeFetch(() => okReply({ content: 'a' }), calls) });
    await port.chat([{ role: 'user', content: 'q' }], [], 1000);
    expect(calls[0].body.chat_template_kwargs).toBeUndefined();
  });

  it('返ってきた道具の呼び出し (引数は文字列) を、Ollama の口と同じ形 (引数はオブジェクト) に直す', async () => {
    const port = makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => okReply({
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_messages', arguments: '{"q":"見積"}' } }],
    })) });
    const r = await port.chat([{ role: 'user', content: 'q' }], [], 1000);
    expect(r.message).toEqual({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_messages', arguments: { q: '見積' } } }] });
  });

  it('送るときは、道具の呼び出しに id を振り、結果を同じ順で tool_call_id に結ぶ', async () => {
    const calls: Call[] = [];
    const port = makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => okReply({ content: 'おわり' }), calls) });
    const history: ChatMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [
        { function: { name: 'a', arguments: { x: 1 } } },
        { function: { name: 'b', arguments: {} } },
      ] },
      { role: 'tool', tool_name: 'a', content: 'A の結果' },
      { role: 'tool', tool_name: 'b', content: 'B の結果' },
    ];
    await port.chat(history, [], 1000);
    const sent = calls[0].body.messages as Array<Record<string, unknown>>;
    expect(sent[1]).toEqual({ role: 'assistant', content: '', tool_calls: [
      { id: 'call_1_0', type: 'function', function: { name: 'a', arguments: '{"x":1}' } },
      { id: 'call_1_1', type: 'function', function: { name: 'b', arguments: '{}' } },
    ] });
    expect(sent[2]).toEqual({ role: 'tool', tool_call_id: 'call_1_0', content: 'A の結果' });
    expect(sent[3]).toEqual({ role: 'tool', tool_call_id: 'call_1_1', content: 'B の結果' });
  });

  it('引数が JSON として読めなければ、空のオブジェクトにして落とさない', async () => {
    const port = makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => okReply({
      content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 't', arguments: '{壊れ' } }],
    })) });
    const r = await port.chat([{ role: 'user', content: 'q' }], [], 1000);
    expect(r.message.tool_calls?.[0].function.arguments).toEqual({});
  });

  it('エラーの応答は status と本文の頭を出して投げる', async () => {
    const f = (async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => 'boom' })) as unknown as typeof fetch;
    const port = makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: f });
    await expect(port.chat([{ role: 'user', content: 'q' }], [], 1000)).rejects.toThrow(/500.*boom/);
  });
});

describe('portFromEnv', () => {
  it('★ 12-19 既定は手元の llama.cpp の口 (127.0.0.1:8090。Ollama のモデルは小野さんの Q0 で全部消した)', () => {
    expect(portFromEnv({}, { model: 'gemma4-26b-a4b', numCtx: 32768 })).toMatchObject({ kind: 'openai', baseUrl: 'http://127.0.0.1:8090' });
  });
  it('LH_LOCAL_API=ollama なら Ollama の口 (取り寄せ直したとき用)', () => {
    expect(portFromEnv({ LH_LOCAL_API: 'ollama' }, { model: 'gemma4:e4b', numCtx: 32768 }).kind).toBe('ollama');
  });
  it('LH_LOCAL_API=openai なら OpenAI 互換の口 (LH_LOCAL_URL、LH_LOCAL_THINK=1 で考えを残す)', () => {
    const p = portFromEnv({ LH_LOCAL_API: 'openai', LH_LOCAL_URL: 'http://127.0.0.1:8090', LH_LOCAL_THINK: '1' }, { model: 'qwen4', numCtx: 32768 });
    expect(p).toMatchObject({ kind: 'openai', baseUrl: 'http://127.0.0.1:8090', think: true });
  });
  it('LH_LOCAL_API=openai で LH_LOCAL_URL が無ければ止める (どこに聞くか分からない)', () => {
    expect(() => portFromEnv({ LH_LOCAL_API: 'openai' }, { model: 'm', numCtx: 8192 })).toThrow(/LH_LOCAL_URL/);
  });
});
