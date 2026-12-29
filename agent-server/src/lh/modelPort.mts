/**
 * LH 段階 4 (docs/18 §6.8) — モデルの口: Ollama の /api/chat に 1 回聞く。
 *
 * - 素の fetch で呼ぶ (ollama-js などは使わない、§6.8)。OpenAI 互換の /v1 ではなく /api/chat (1 回ごとに num_ctx・keep_alive を渡せる、§6.6 の★)
 * - ★ 呼び出しは 1 列 (§4.7)。同じ口から同時に頼まれても Ollama には 1 本ずつ
 * - 1 回ごとの時間切れで打ち切る (fetch を abort)
 * - 読んだ / 書いたトークン数と秒数を返す。読んだ数が枠 (num_ctx) に張り付いたら truncatedSuspect
 *   (前置きが黙って切られたかも。§6.8 の「送った量と合うか」はトークンの数え方が手元に無いので、こちらの見方を先に使う)
 */

import { LhCancelledError, raceCancel } from './cancel.mts';

export interface ToolCall { function: { name: string; arguments: Record<string, unknown> } }
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  /** role: 'tool' のとき、どの道具の結果か */
  tool_name?: string;
  /** ★ 12-19 (LH_LOCAL_VISION): 見せる画像 (base64、Ollama の形のまま)。OpenAI 互換の口では data URL に直して送る */
  images?: string[];
}
export interface ToolSpec { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }

export interface ChatResult {
  message: ChatMessage;
  model: string;
  promptTokens: number;
  outputTokens: number;
  seconds: number;
  truncatedSuspect: boolean;
  /** ★ 12-21 1 回に書く長さの上限で止まった (OpenAI 互換の口の finish_reason: length)。途中までの答えは message に入っている */
  cutByLength?: boolean;
  /** ★ 12-21 考え (think: true のときだけ。llama.cpp の reasoning_content)。対話の CLI の /think で画面に出す */
  reasoning?: string;
}

export interface ModelPort {
  readonly model: string;
  /** ★ 12-30 signal: 止めるボタンの合図 (docs/18 §4.7)。立ったら走っている fetch を打ち切り、列で待つ分は始めずに LhCancelledError */
  chat(messages: ChatMessage[], tools: ToolSpec[], timeoutMs: number, signal?: AbortSignal): Promise<ChatResult>;
}

/** ★ 12-30 止める合図を、1 回の呼び出しの AbortController につなぐ。外すための関数を返す */
function linkCancel(ac: AbortController, signal: AbortSignal | undefined): () => void {
  if (!signal) return () => {};
  if (signal.aborted) { ac.abort(); return () => {}; }
  const onAbort = () => ac.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}
/** 列に並ぶ: 前の呼び出しが終わってから、止められていなければ始める */
function enqueue<T>(tail: Promise<unknown>, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  return tail.then(() => {
    if (signal?.aborted) throw new LhCancelledError();
    return run();
  });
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

  async function once(messages: ChatMessage[], tools: ToolSpec[], timeoutMs: number, signal?: AbortSignal): Promise<ChatResult> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const unlink = linkCancel(ac, signal);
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
        if (signal?.aborted) throw new LhCancelledError();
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
      if (signal?.aborted) throw err instanceof LhCancelledError ? err : new LhCancelledError();
      if (ac.signal.aborted && !(err instanceof Error && /時間切れ/.test(err.message))) {
        throw new Error(`モデルの口: 時間切れ (${Math.round(timeoutMs / 1000)} 秒、${o.model})`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      unlink();
    }
  }

  return {
    model: o.model,
    chat(messages, tools, timeoutMs, signal) {
      const run = enqueue(tail, signal, () => once(messages, tools, timeoutMs, signal));
      tail = run.catch(() => undefined);   // 前の失敗で列を止めない
      return raceCancel(run, signal);   // ★ 12-30 列で待っている間に止められたら、前の呼び出しを待たずに返す
    },
  };
}

/**
 * ★ 12-18 夜 (小野さん A): もう 1 つの口 — OpenAI 互換の /v1/chat/completions (llama.cpp の llama-server)。
 * Qwen4-35B-A3B は Ollama に無いので llama.cpp で動かす。返す形は Ollama の口と同じ (ModelPort)。
 * - 道具の呼び出しは OpenAI の決まりに直して送る (id を振る・引数は JSON の文字列・結果は tool_call_id で結ぶ)
 * - 考え (thinking) は既定で切る (Ollama の口の think:false と同じ条件で比べる)。think: true で残す
 * - num_ctx は送れない (枠は llama-server の起動の -c で決まる)。張り付きの見方だけ同じにする
 */
export interface OpenAiPortOptions {
  baseUrl: string;
  model: string;
  numCtx: number;
  think?: boolean;
  temperature?: number;
  /**
   * ★ 12-21 1 回に書く長さの上限 (max_tokens、既定 3000)。Gemma 4 26B は画像 3 枚の文字起こしを 5 千トークン書き続け、
   * 29 トークン/秒で 180 秒の時間切れに当たって答えを全部失った (うまくいった回でも 1,800〜2,000)。
   * 上限で止まれば途中までの答えが返る。既定 2500: 12-21 の試しで 3000 が 108 秒 → 2500 は約 90 秒で、ふつうの 1 回 (120 秒) にも収まる
   * (監査 18 周目の 1: 上限が時間切れより先に来ないと、全部失うのは前と同じ)
   */
  maxTokens?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export const DEFAULT_MAX_TOKENS = 2500;

type OaToolCall = { id?: string; type?: string; function: { name: string; arguments: string | Record<string, unknown> } };

function toOpenAiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const pending: string[] = [];   // まだ結果の来ていない呼び出しの id (送った順)
  return messages.map((m, i) => {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const calls = m.tool_calls.map((c, k) => {
        const id = `call_${i}_${k}`;
        pending.push(id);
        return { id, type: 'function', function: { name: c.function.name, arguments: JSON.stringify(c.function.arguments ?? {}) } };
      });
      return { role: 'assistant', content: m.content ?? '', tool_calls: calls };
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: pending.shift() ?? `call_orphan_${i}`, content: m.content };
    }
    if (m.images?.length) {
      return { role: m.role, content: [
        { type: 'text', text: m.content },
        ...m.images.map((d) => ({ type: 'image_url', image_url: { url: `data:${imageMime(d)};base64,${d}` } })),
      ] };
    }
    return { role: m.role, content: m.content };
  });
}

/** base64 の頭で種類を見る (分からなければ jpeg。llama.cpp は中身で読むので種類は目安) */
function imageMime(b64: string): string {
  if (b64.startsWith('iVBOR')) return 'image/png';
  if (b64.startsWith('R0lG')) return 'image/gif';
  if (b64.startsWith('UklG')) return 'image/webp';
  return 'image/jpeg';
}

function fromOpenAiCalls(calls: OaToolCall[] | undefined): ToolCall[] {
  return (calls ?? []).map((c) => {
    let args: Record<string, unknown> = {};
    if (typeof c.function.arguments === 'string') {
      try { const v = JSON.parse(c.function.arguments || '{}'); if (v && typeof v === 'object') args = v; } catch { args = {}; }
    } else if (c.function.arguments && typeof c.function.arguments === 'object') {
      args = c.function.arguments;
    }
    return { function: { name: c.function.name, arguments: args } };
  });
}

export function makeOpenAiPort(o: OpenAiPortOptions): ModelPort {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? (() => Date.now());
  let tail: Promise<unknown> = Promise.resolve();

  async function once(messages: ChatMessage[], tools: ToolSpec[], timeoutMs: number, signal?: AbortSignal): Promise<ChatResult> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const unlink = linkCancel(ac, signal);
    const t0 = now();
    try {
      const body = {
        model: o.model,
        messages: toOpenAiMessages(messages),
        ...(tools.length ? { tools } : {}),
        stream: false,
        temperature: o.temperature ?? 0,
        max_tokens: o.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(o.think ? {} : { chat_template_kwargs: { enable_thinking: false } }),
      };
      let res: Response;
      try {
        res = await doFetch(`${o.baseUrl.replace(/\/$/, '')}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
      } catch (err) {
        if (signal?.aborted) throw new LhCancelledError();
        if (ac.signal.aborted) throw new Error(`モデルの口: 時間切れ (${Math.round(timeoutMs / 1000)} 秒、${o.model})`);
        throw err;
      }
      if (!res.ok) throw new Error(`モデルの口: OpenAI 互換の口が ${res.status} を返した (${(await res.text()).slice(0, 300)})`);
      const j = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null; tool_calls?: OaToolCall[]; reasoning_content?: string | null }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const msg = j.choices?.[0]?.message;
      const calls = fromOpenAiCalls(msg?.tool_calls);
      const promptTokens = j.usage?.prompt_tokens ?? 0;
      return {
        message: { role: 'assistant', content: msg?.content ?? '', ...(calls.length ? { tool_calls: calls } : {}) },
        model: o.model,
        promptTokens,
        outputTokens: j.usage?.completion_tokens ?? 0,
        seconds: Math.round((now() - t0) / 100) / 10,
        truncatedSuspect: promptTokens >= o.numCtx,
        ...(j.choices?.[0]?.finish_reason === 'length' ? { cutByLength: true } : {}),
        ...(msg?.reasoning_content?.trim() ? { reasoning: msg.reasoning_content.trim() } : {}),
      };
    } catch (err) {
      if (signal?.aborted) throw err instanceof LhCancelledError ? err : new LhCancelledError();
      if (ac.signal.aborted && !(err instanceof Error && /時間切れ/.test(err.message))) {
        throw new Error(`モデルの口: 時間切れ (${Math.round(timeoutMs / 1000)} 秒、${o.model})`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      unlink();
    }
  }

  return {
    model: o.model,
    chat(messages, tools, timeoutMs, signal) {
      const run = enqueue(tail, signal, () => once(messages, tools, timeoutMs, signal));
      tail = run.catch(() => undefined);
      return raceCancel(run, signal);
    },
  };
}

/** 手元の llama.cpp の口 (★ 12-19 既定。Ollama のモデルは小野さんの Q0 で全部消した) */
export const DEFAULT_LOCAL_URL = 'http://127.0.0.1:8090';
/**
 * どちらの口で聞くかを env で選ぶ。★ 12-19 既定は手元の llama.cpp (DEFAULT_LOCAL_URL)。LH_LOCAL_API=ollama なら Ollama。
 * LH_LOCAL_API=openai と明示したときは、どこに聞くかを LH_LOCAL_URL で必ず書く (書き忘れを既定で黙って埋めない)
 */
export function portFromEnv(
  env: NodeJS.ProcessEnv,
  o: { model: string; numCtx: number },
): ModelPort & { kind: 'ollama' | 'openai'; baseUrl: string; think?: boolean } {
  const api = env.LH_LOCAL_API?.trim() ?? '';
  if (api !== 'ollama') {
    const baseUrl = env.LH_LOCAL_URL?.trim() || (api === 'openai' ? '' : DEFAULT_LOCAL_URL);
    if (!baseUrl) throw new Error('LH_LOCAL_API=openai には LH_LOCAL_URL (例 http://127.0.0.1:8090) が要ります');
    const think = env.LH_LOCAL_THINK === '1';
    const mt = Number(env.LH_LOCAL_MAX_TOKENS);   // ★ 12-21 速い機械 (Mac) で上限を変えるため。正の整数でなければ既定
    const maxTokens = Number.isInteger(mt) && mt > 0 ? mt : DEFAULT_MAX_TOKENS;
    return { kind: 'openai', baseUrl, think, ...makeOpenAiPort({ baseUrl, model: o.model, numCtx: o.numCtx, think, maxTokens }) };
  }
  const baseUrl = env.OLLAMA_URL || 'http://127.0.0.1:11434';
  return { kind: 'ollama', baseUrl, ...makeOllamaPort({ baseUrl, model: o.model, numCtx: o.numCtx, keepAlive: '30m' }) };
}
