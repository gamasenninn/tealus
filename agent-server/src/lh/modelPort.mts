/**
 * LH 段階 4 (docs/18 §6.8) — モデルの口: Ollama の /api/chat に 1 回聞く。
 *
 * - 素の fetch で呼ぶ (ollama-js などは使わない、§6.8)。OpenAI 互換の /v1 ではなく /api/chat (1 回ごとに num_ctx・keep_alive を渡せる、§6.6 の★)
 * - ★ 呼び出しは 1 列 (§4.7)。同じ口から同時に頼まれても Ollama には 1 本ずつ
 * - 1 回ごとの時間切れで打ち切る (fetch を abort)
 * - 読んだ / 書いたトークン数と秒数を返す。読んだ数が枠 (num_ctx) に張り付いたら truncatedSuspect
 *   (前置きが黙って切られたかも。§6.8 の「送った量と合うか」はトークンの数え方が手元に無いので、こちらの見方を先に使う)
 */

export interface ToolCall { function: { name: string; arguments: Record<string, unknown> } }
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  /** role: 'tool' のとき、どの道具の結果か */
  tool_name?: string;
}
export interface ToolSpec { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }

export interface ChatResult {
  message: ChatMessage;
  model: string;
  promptTokens: number;
  outputTokens: number;
  seconds: number;
  truncatedSuspect: boolean;
}

export interface ModelPort {
  readonly model: string;
  chat(messages: ChatMessage[], tools: ToolSpec[], timeoutMs: number): Promise<ChatResult>;
}

export interface OllamaPortOptions {
  baseUrl: string;
  model: string;
  numCtx: number;
  keepAlive?: string;
  /** 既定 0 (同じ問いで同じ答え。12-18 fable B: 1 問 1 回で比べられるように) */
  temperature?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export function makeOllamaPort(o: OllamaPortOptions): ModelPort {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? (() => Date.now());
  let tail: Promise<unknown> = Promise.resolve();

  async function once(messages: ChatMessage[], tools: ToolSpec[], timeoutMs: number): Promise<ChatResult> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const t0 = now();
    try {
      const body = {
        model: o.model,
        messages,
        ...(tools.length ? { tools } : {}),
        think: false,
        stream: false,
        ...(o.keepAlive ? { keep_alive: o.keepAlive } : {}),
        options: { num_ctx: o.numCtx, temperature: o.temperature ?? 0 },
      };
      let res: Response;
      try {
        res = await doFetch(`${o.baseUrl.replace(/\/$/, '')}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
      } catch (err) {
        if (ac.signal.aborted) throw new Error(`モデルの口: 時間切れ (${Math.round(timeoutMs / 1000)} 秒、${o.model})`);
        throw err;
      }
      if (!res.ok) throw new Error(`モデルの口: Ollama が ${res.status} を返した (${(await res.text()).slice(0, 300)})`);
      const j = (await res.json()) as { message?: ChatMessage; prompt_eval_count?: number; eval_count?: number };
      const promptTokens = j.prompt_eval_count ?? 0;
      return {
        message: { role: 'assistant', content: j.message?.content ?? '', ...(j.message?.tool_calls?.length ? { tool_calls: j.message.tool_calls } : {}) },
        model: o.model,
        promptTokens,
        outputTokens: j.eval_count ?? 0,
        seconds: Math.round((now() - t0) / 100) / 10,
        truncatedSuspect: promptTokens >= o.numCtx,
      };
    } catch (err) {
      if (ac.signal.aborted && !(err instanceof Error && /時間切れ/.test(err.message))) {
        throw new Error(`モデルの口: 時間切れ (${Math.round(timeoutMs / 1000)} 秒、${o.model})`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    model: o.model,
    chat(messages, tools, timeoutMs) {
      const run = tail.then(() => once(messages, tools, timeoutMs));
      tail = run.catch(() => undefined);   // 前の失敗で列を止めない
      return run;
    },
  };
}
