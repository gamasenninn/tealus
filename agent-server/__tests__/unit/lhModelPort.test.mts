/**
 * LH 段階 4 (docs/18 §6.8) — モデルの口: Ollama の /api/chat に 1 回聞く。
 * ★ 1 列に並べる (§4.7)・1 回ごとの時間切れ・読んだトークン数を記録・枠に張り付いたら「切られたかも」
 */
import { makeOllamaPort, type ChatMessage } from '../../src/lh/modelPort.mts';

type Call = { url: string; body: Record<string, unknown> };

function fakeFetch(reply: (body: Record<string, unknown>, n: number) => unknown, calls: Call[] = [], delayMs = 0) {
  let n = 0;
  const f = async (url: string, init: { body: string; signal?: AbortSignal }) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const i = n++;
    if (delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        init.signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
    }
    return { ok: true, status: 200, json: async () => reply(body, i), text: async () => '' };
  };
  return f as unknown as typeof fetch;
}

const ok = (content: string, extra: Record<string, unknown> = {}) => ({
  message: { role: 'assistant', content, ...extra },
  prompt_eval_count: 100, eval_count: 20, done: true,
});

const msgs: ChatMessage[] = [{ role: 'user', content: 'こんにちは' }];

describe('makeOllamaPort', () => {
  it('/api/chat に model・messages・tools・think:false・stream:false・num_ctx・keep_alive を送り、答えとトークン数を返す', async () => {
    const calls: Call[] = [];
    const port = makeOllamaPort({ baseUrl: 'http://127.0.0.1:11434', model: 'gemma4:e4b', numCtx: 32768, keepAlive: '30m', fetch: fakeFetch(() => ok('やあ'), calls) });
    const tools = [{ type: 'function' as const, function: { name: 'list_rooms', description: '部屋の一覧', parameters: { type: 'object', properties: {} } } }];
    const r = await port.chat(msgs, tools, 10_000);
    expect(calls[0].url).toBe('http://127.0.0.1:11434/api/chat');
    expect(calls[0].body).toMatchObject({ model: 'gemma4:e4b', messages: msgs, tools, think: false, stream: false, keep_alive: '30m', options: { num_ctx: 32768, temperature: 0 } });
    expect(r.message.content).toBe('やあ');
    expect(r).toMatchObject({ model: 'gemma4:e4b', promptTokens: 100, outputTokens: 20, truncatedSuspect: false });
    expect(typeof r.seconds).toBe('number');
  });

  it('道具が無ければ tools を送らない', async () => {
    const calls: Call[] = [];
    const port = makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => ok('a'), calls) });
    await port.chat(msgs, [], 1000);
    expect(calls[0].body).not.toHaveProperty('tools');
  });

  it('道具の呼び出しをそのまま返す', async () => {
    const port = makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => ok('', { tool_calls: [{ function: { name: 'list_rooms', arguments: {} } }] })) });
    const r = await port.chat(msgs, [], 1000);
    expect(r.message.tool_calls).toEqual([{ function: { name: 'list_rooms', arguments: {} } }]);
  });

  it('★ 読んだ数が枠に張り付いたら「切られたかも」(§6.8 の代わりの見方)', async () => {
    const port = makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 1000, fetch: fakeFetch(() => ({ ...ok('a'), prompt_eval_count: 1000 })) });
    const r = await port.chat(msgs, [], 1000);
    expect(r.truncatedSuspect).toBe(true);
  });

  it('★ 1 列に並べる: 同時に 2 つ頼んでも、Ollama には 1 本ずつ', async () => {
    let inFlight = 0, maxInFlight = 0;
    const f = (async () => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return { ok: true, status: 200, json: async () => ok('a'), text: async () => '' };
    }) as unknown as typeof fetch;
    const port = makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: f });
    await Promise.all([port.chat(msgs, [], 1000), port.chat(msgs, [], 1000)]);
    expect(maxInFlight).toBe(1);
  });

  it('★ 時間切れは打ち切ってエラー (次の頼みは止まらない)', async () => {
    const port = makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => ok('a'), [], 200) });
    await expect(port.chat(msgs, [], 20)).rejects.toThrow(/時間切れ/);
    const port2 = makeOllamaPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: fakeFetch(() => ok('b')) });
    await expect(port2.chat(msgs, [], 1000)).resolves.toMatchObject({ message: { content: 'b' } });
  });

  it('Ollama がエラーを返したら status と本文つきのエラー', async () => {
    const f = (async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => 'model "zz" not found' })) as unknown as typeof fetch;
    const port = makeOllamaPort({ baseUrl: 'http://x', model: 'zz', numCtx: 8192, fetch: f });
    await expect(port.chat(msgs, [], 1000)).rejects.toThrow(/404.*not found/);
  });
});
