/**
 * LH 段階 4 (docs/18 §2・§4.3・§7) — 自前のループ。ローカルのモデルで ③ を回す。
 *
 * モデル → (道具を呼ぶなら) 道具 → 結果を role:tool で返す → モデル … を、ハーネスが回す。
 * - 手数 (maxSteps) と秒数 (budgetMs) に上限。尽きたら道具なしで「ここまでで分かったことで答えて」を 1 回だけ
 *   (小さいモデルは道具を呼び続けることがある。答えなしで終わらせない)
 * - 知らない道具は呼ばずに「ありません」と返す (許可リストの外を呼ばせない)。道具の失敗は文で返し、便は止めない
 * - 道具の結果は maxToolChars で切る (8B・32k の枠を道具 1 つで食わない)
 * ★ モデルの口・道具はこのファイルの外から渡す (どのモデルか・どの道具かを知らない、§6.8)
 */
import type { ChatMessage, ModelPort, ToolSpec } from './modelPort.mts';
import { LhCancelledError, raceCancel, throwIfCancelled } from './cancel.mts';

export interface LoopTools {
  specs: ToolSpec[];
  call: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** ★ 12-19: 直前の呼び出しで出た画像 (base64) を取り出す。見せない設定なら無い / 空 */
  takeImages?: () => string[];
}

export interface LoopStep {
  step: number;
  seconds: number;
  promptTokens: number;
  outputTokens: number;
  truncatedSuspect: boolean;
  final?: boolean;
  /** この手の答えを使わず、道具を呼ぶよう促した */
  nudged?: boolean;
  /** ★ 12-20 keepIfIgnored: この手の返事を捨て、促す前の答えに戻した (捨てた返事の頭 100 字) */
  keptAnswer?: { dropped: string };
  /** ★ 12-21 answerNudge の書き直しの行き先: rewrite = 書き直しを使った / before = 頼む前の答えに戻した (dropped は捨てた側の頭 100 字) */
  answerFix?: { used: 'rewrite' | 'before'; dropped: string };
  /** ★ 12-21 モデルが 1 回に書く長さの上限で止まった (ChatResult.cutByLength) */
  cutByLength?: boolean;
  tools: Array<{ name: string; ok: boolean; chars?: number; args?: Record<string, unknown>; /** 結果の頭 300 字 (記録を読むため) */ head?: string }>;
}

/**
 * ★ 12-21 ループの途中の知らせ (対話の CLI の /debug、docs/18 §5.4)。記録 (LoopStep) に残す物を、その場で流す。
 * call = モデルに聞く前 (messages はその時の会話の写し) / reply = 返事 / tool = 道具を呼ぶ前 / result = 道具の結果 /
 * harness = ハーネスのしたこと (促し・くり返し・切れた など) / error = モデルの口が落ちた
 */
export type LoopEvent =
  | { kind: 'call'; step: number; timeoutMs: number; final: boolean; messages: ChatMessage[] }
  | { kind: 'reply'; step: number; seconds: number; promptTokens: number; outputTokens: number; cut: boolean; toolCalls: number; text: string; reasoning?: string }
  | { kind: 'tool'; step: number; name: string; args: Record<string, unknown> }
  | { kind: 'result'; step: number; name: string; ok: boolean; chars: number; head: string; images: number }
  | { kind: 'harness'; step: number; note: string }
  | { kind: 'error'; step: number; message: string };

export interface LoopResult {
  answer: string | null;
  stopped: 'answer' | 'steps' | 'time' | 'error';
  steps: LoopStep[];
  error?: string;
  /** ★ 12-18: 会話の全部 (localRun の確かめで、読んだ道具の結果を見るため) */
  messages?: ChatMessage[];
}

export interface LoopOptions {
  system: string;
  request: string;
  port: ModelPort;
  tools: LoopTools;
  now: () => number;
  maxSteps?: number;
  budgetMs?: number;
  /** 最後の (道具なしの) 1 回のために残す分 */
  finalReserveMs?: number;
  stepTimeoutMs?: number;
  /**
   * ★ 12-21 最初の 1 回だけの時間切れ (既定 180 秒)。最初は依頼の全部 (DB の一覧などで 1.3 万トークン) をモデルが読み込むので
   * 50〜64 秒かかり、90 秒では 12-20 に 2 回切れた。2 回目からは読み込み済みの分が使い回されるので stepTimeoutMs のまま。
   * 全体の枠 (budgetMs から最後の分を引いた残り) より長くはしない。
   * ★ 12-21 道具が画像を添えた次の 1 回 (最後の道具なしの 1 回も) もこの長さ。画像を読むのも新しい読み込みで、
   * 12-21 N6 は画像 3 枚の次の 1 回が 90 秒で切れた (1 回目は 12 秒)
   */
  firstStepTimeoutMs?: number;
  maxToolChars?: number;
  /**
   * ★ 12-18: まだ道具を 1 つも使っていないのに答えたら、1 回だけこの文で促す (無ければ促さない)。
   * gemma4:e4b は「確かめます」と書いて道具を呼ばずに止まる (温度 0 で 9 問中 0 回)。促すと 3/3 で検索を呼んだ
   */
  nudge?: string;
  /** ★ 12-19: この道具を呼ばずに答えたら、1 つにつき 1 回だけ促す (ほかの道具を使っていても。並べた順に) */
  requiredTools?: Array<{ name: string; nudge: string; /** ★ 12-20 促しても呼ばなかったら、促す前の答えを使う (促しは「要るなら呼んで」の条件つき。返事の「承知しました」で答えを潰さない) */ keepIfIgnored?: boolean }>;
  /** 促す回数の上限 (既定 1)。12-18 local 2 回目: 1 回目の促しに「検索します」と書くだけで呼ばない便が 10 問中 4 問 */
  maxNudges?: number;
  /**
   * ★ 12-18: 指示を system の役でなく、依頼の後ろ (同じ user の文) に置く。gemma4:e4b は system の役の文があると道具を呼びにくい
   * (12-18 の調べ: 指示を依頼の後ろに置くと 3/3 呼んだ。system の役では 0〜2/3。DB の手引き 1 万トークンを載せると促しても呼ばなかった)
   */
  instructionsAfterRequest?: boolean;
  /** ★ 12-18: 道具の結果にハーネスの書き添えを足す (例: 依頼と違う日の投稿だと知らせる。localRun の dateNote) */
  annotate?: (name: string, args: Record<string, unknown>, out: string) => string;
  /**
   * ★ 12-21: 答えを機械で見て、書き直しを頼む文 (ask) と、返ってきた書き直しを受け取るかの判定 (accept) を返す (null なら頼まない)。
   * 1 便で 1 回だけ、ほかの促しが済んだ最後の答えにだけ聞く。
   * 書き直しが空・accept が false (「承知しました」だけ等、監査 14 周目の 1)・時間や手数が尽きた・モデルの口が落ちたときは、頼む前の答えを使う
   */
  answerNudge?: (answer: string) => { ask: string; accept: (rewrite: string) => boolean } | null;
  /** ★ 12-20 対話の CLI (docs/18 §5.4): 道具を呼ぶ前に知らせる (途中の 1 行に使う)。投げても止めない */
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  /** ★ 12-21 途中の知らせ (LoopEvent)。投げても止めない */
  onEvent?: (e: LoopEvent) => void;
  /**
   * ★ 12-30 止めるボタンの合図 (docs/18 §4.7、#701 の 5)。モデルを呼ぶ前・道具を呼ぶ前に見て、立っていれば LhCancelledError で抜ける。
   * モデルの口にも渡す (走っている fetch を打ち切る)。走っている道具は待たない (片づけは呼んだ側の finally)。答えは返さない
   */
  signal?: AbortSignal;
}

/** 引数の並びによらない呼び出しの鍵 (同じ呼び出しのくり返しを見分ける) */
function callKey(name: string, args: Record<string, unknown>): string {
  const sorted = Object.keys(args).sort().map((k) => [k, args[k]]);
  return `${name}:${JSON.stringify(sorted)}`;
}

const SEP = '\n\n---\n\n';
const CUT_NOTE = '(答えが長くなったので、ここで切れています。続きが要るときは、範囲を絞って聞き直してください)';
const FINAL_ASK = 'ここまでで道具を使うのは終わりです。ここまでに分かったことだけで、依頼への答えを書いてください。確かめられなかったことは、そう書いてください。';

export async function runLocalLoop(o: LoopOptions): Promise<LoopResult> {
  const maxSteps = o.maxSteps ?? 8;
  const budgetMs = o.budgetMs ?? 240_000;
  const finalReserveMs = o.finalReserveMs ?? 30_000;
  const stepTimeoutMs = o.stepTimeoutMs ?? 120_000;   // ★ 12-21 90→120 秒 (書く長さの上限 2500 ≒ 90 秒が先に来るように。全体の 240 秒は変えない)
  const firstStepTimeoutMs = o.firstStepTimeoutMs ?? 180_000;
  const maxToolChars = o.maxToolChars ?? 6_000;
  const start = o.now();
  const left = () => budgetMs - (o.now() - start);
  const known = new Set(o.tools.specs.map((s) => s.function.name));
  const messages: ChatMessage[] = o.instructionsAfterRequest
    ? [{ role: 'user', content: `${o.request}${SEP}${o.system}` }]
    : [{ role: 'system', content: o.system }, { role: 'user', content: o.request }];
  const steps: LoopStep[] = [];
  let usedTool = false;
  let nudges = 0;
  const calledNames = new Set<string>();
  const requiredNudged = new Set<string>();
  const called = new Set<string>();
  /** ★ 12-20 keepIfIgnored の促しの前の答え (その道具を呼ばずに次も答えたら、こちらを答えにする) */
  let kept: { name: string; answer: string; cut: boolean } | null = null;
  /** ★ 12-21 answerNudge で書き直しを頼んだときの、頼む前の答え (beforeFixCut = その答えが長さの上限で切れていた) */
  let beforeFix: string | null = null;
  let beforeFixCut = false;
  let acceptFix: ((rewrite: string) => boolean) | null = null;
  let answerNudged = false;
  /** ★ 12-21 直前の手で画像を添えた (次のモデルの 1 回は画像を読み込むので firstStepTimeoutMs まで待つ) */
  let imagesPending = false;
  /** 次の 1 回の時間切れ: 最初の 1 回と画像を添えた次の 1 回は長く、ほかは stepTimeoutMs。どれも cap (残りの枠) より長くしない */
  const nextTimeout = (first: boolean, cap: number) => {
    const ms = first || imagesPending ? firstStepTimeoutMs : stepTimeoutMs;
    imagesPending = false;
    return Math.max(Math.min(ms, cap), 1_000);
  };

  const record = (n: number, r: { seconds: number; promptTokens: number; outputTokens: number; truncatedSuspect: boolean; cutByLength?: boolean }, final = false): LoopStep => {
    const s: LoopStep = { step: n, seconds: r.seconds, promptTokens: r.promptTokens, outputTokens: r.outputTokens, truncatedSuspect: r.truncatedSuspect, ...(final ? { final } : {}), ...(r.cutByLength ? { cutByLength: true } : {}), tools: [] };
    steps.push(s);
    return s;
  };
  const text = (s: string) => (s.trim() ? s.trim() : null);
  /** ★ 12-21 途中の知らせ。投げても止めない */
  const emit = (e: LoopEvent) => { try { o.onEvent?.(e); } catch { /* 知らせが落ちても進める */ } };
  const note = (step: number, s: string) => emit({ kind: 'harness', step, note: s });
  /** モデルに 1 回聞く (聞く前・返事・落ちたを知らせる) */
  const ask = async (step: number, tools: ToolSpec[], timeoutMs: number, final: boolean) => {
    throwIfCancelled(o.signal);
    emit({ kind: 'call', step, timeoutMs, final, messages: messages.slice() });
    try {
      const r = await o.port.chat(messages, tools, timeoutMs, o.signal);
      emit({ kind: 'reply', step, seconds: r.seconds, promptTokens: r.promptTokens, outputTokens: r.outputTokens, cut: !!r.cutByLength, toolCalls: r.message.tool_calls?.length ?? 0, text: r.message.content ?? '', ...(r.reasoning ? { reasoning: r.reasoning } : {}) });
      return r;
    } catch (err) {
      if (o.signal?.aborted) throw err instanceof LhCancelledError ? err : new LhCancelledError();   // ★ 12-30 止められた (落ちたとは言わない)
      emit({ kind: 'error', step, message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  };
  /** ★ 12-21 長さの上限で切れた答えは、そう書き添えて返す (書き添えは返すときだけ。促し・書き直しの判定には素の答えを使う) */
  const withCut = (a: string | null, cut: boolean) => {
    if (!(a && cut)) return a;
    note(steps.length, '答えが書く長さの上限で切れた (「切れています」を書き添えて返す)');
    return `${a}\n\n${CUT_NOTE}`;
  };

  /** ★ 監査 11 周目: 促しのあとで時間・手数が尽きた / 呼び出しが落ちたときは、促す前の答えを使う (「OK」を答えにしない) */
  const keptResult = (stopped: 'answer' | 'steps' | 'time', error?: string): LoopResult | null => {
    const k = kept && text(kept.answer);
    const a = k ? withCut(k, kept!.cut) : withCut(beforeFix, beforeFixCut);   // ★ 12-21 書き直しを頼んだ後に尽きた・落ちたときは、頼む前の答え
    if (a) note(steps.length, `${error ? 'モデルの口が落ちた' : '手数・時間が尽きた'}ので、促す (書き直しを頼む) 前の答えを使う`);
    return a ? { answer: a, stopped, steps, messages, ...(error ? { error } : {}) } : null;
  };

  async function finalAnswer(stopped: 'answer' | 'steps' | 'time'): Promise<LoopResult> {
    const k = keptResult(stopped);
    if (k) return k;
    messages.push({ role: 'user', content: FINAL_ASK });
    note(steps.length, `${{ steps: '手数が尽きた', time: '時間の枠が残り少ない', answer: '道具の後の答えが空' }[stopped]}ので、道具なしで「ここまでで答えて」を聞く`);
    try {
      const r = await ask(steps.length + 1, [], nextTimeout(false, left()), true);
      record(steps.length + 1, r, true);
      return { answer: withCut(text(r.message.content), !!r.cutByLength), stopped, steps, messages };
    } catch (err) {
      if (err instanceof LhCancelledError) throw err;
      return { answer: null, stopped: 'error', steps, messages, error: err instanceof Error ? err.message : String(err) };
    }
  }

  for (let n = 1; n <= maxSteps; n++) {
    throwIfCancelled(o.signal);
    const room = left() - finalReserveMs;
    if (n > 1 && room <= 0) return finalAnswer('time');
    let r;
    try {
      r = await ask(n, o.tools.specs, nextTimeout(n === 1, room), false);
    } catch (err) {
      if (err instanceof LhCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      return keptResult('answer', msg) ?? { answer: null, stopped: 'error', steps, messages, error: msg };
    }
    const s = record(n, r);
    const calls = r.message.tool_calls ?? [];
    if (!calls.length) {
      let content = r.message.content ?? '';
      let cut = !!r.cutByLength;
      // ★ 12-20 keepIfIgnored: 促しても呼ばなかった → 返事を捨てて促す前の答えに戻し、そのまま下の流れ (残りの促し・空なら最後の問い) に通す (監査 11 周目)
      if (kept && !calledNames.has(kept.name)) {
        s.keptAnswer = { dropped: content.trim().slice(0, 100) };
        note(n, `促しても ${kept.name} を呼ばなかったので、促す前の答えに戻す`);
        content = kept.answer;
        cut = kept.cut;
        kept = null;
      }
      const req = (o.requiredTools ?? []).find((t) => !requiredNudged.has(t.name) && !calledNames.has(t.name) && known.has(t.name));
      if (req) {
        requiredNudged.add(req.name);
        s.nudged = true;
        if (req.keepIfIgnored) kept = { name: req.name, answer: content, cut };   // ★ 空の答えも持つ (戻したら下の「空なら最後の問い」に乗る)
        note(n, `促し (${req.name} を呼ばずに答えた): ${req.nudge.slice(0, 80)}`);
        messages.push({ role: 'assistant', content }, { role: 'user', content: req.nudge });
        continue;
      }
      if (o.nudge && !usedTool && nudges < (o.maxNudges ?? 1)) {
        nudges++;
        s.nudged = true;
        note(n, `促し (道具を使わずに答えた): ${o.nudge.slice(0, 80)}`);
        messages.push({ role: 'assistant', content }, { role: 'user', content: o.nudge });
        continue;
      }
      // ★ 12-18: 道具のあとに空の答え (gemma4:e4b で出た) → 「ここまでで答えて」を 1 回
      // ★ 12-21 書き直しが空なら、頼む前の答え
      if (beforeFix) {
        const rewrite = text(content);
        const use = rewrite !== null && (acceptFix ? acceptFix(rewrite) : true);
        s.answerFix = use ? { used: 'rewrite', dropped: beforeFix.slice(0, 100) } : { used: 'before', dropped: content.trim().slice(0, 100) };
        note(n, use ? '書き直しを受け取った' : '書き直しを受け取らず、頼む前の答えを使う');
        return { answer: use ? withCut(rewrite, cut) : withCut(beforeFix, beforeFixCut), stopped: 'answer', steps, messages };
      }
      if (!text(content) && usedTool) return finalAnswer('answer');
      if (o.answerNudge && !answerNudged && text(content)) {
        answerNudged = true;
        const fix = o.answerNudge(content);
        if (fix) {
          beforeFix = text(content);
          beforeFixCut = cut;
          acceptFix = fix.accept;
          s.nudged = true;
          note(n, `書き直しを頼む: ${fix.ask.slice(0, 80)}`);
          messages.push({ role: 'assistant', content }, { role: 'user', content: fix.ask });
          continue;
        }
      }
      return { answer: withCut(text(content), cut), stopped: 'answer', steps, messages };
    }
    // ★ 12-21 呼び出しの途中で書く長さの上限に当たった → 引数の JSON が切れている (読めないと {} になる)。呼ばずに、そう返す (監査 18 周目の 2)
    if (r.cutByLength) {
      note(n, `道具の呼び出しが書く長さの上限で切れたので呼ばない: ${calls.map((c) => c.function?.name ?? '').join(', ')}`);
      messages.push({ role: 'assistant', content: r.message.content ?? '', tool_calls: calls });
      for (const c of calls) {
        const name = c.function?.name ?? '';
        s.tools.push({ name, ok: false, args: (c.function?.arguments ?? {}) as Record<string, unknown>, head: 'cut' });
        messages.push({ role: 'tool', tool_name: name, content: '(ハーネスから: この呼び出しは長すぎて途中で切れたので、呼んでいません。短く分けて呼び直してください)' });
      }
      continue;
    }
    usedTool = true;   // ★ 切れた呼び出しは道具が走っていないので数えない (監査 19 周目の 1)

    messages.push({ role: 'assistant', content: r.message.content ?? '', tool_calls: calls });
    for (const c of calls) {
      throwIfCancelled(o.signal);   // ★ 12-30 止められていたら次の道具を呼ばない
      const name = c.function?.name ?? '';
      const args = (c.function?.arguments ?? {}) as Record<string, unknown>;
      calledNames.add(name);
      if (!known.has(name)) {
        note(n, `知らない道具なので呼ばない: ${name}`);
        s.tools.push({ name, ok: false, args });
        messages.push({ role: 'tool', tool_name: name, content: `道具「${name}」はありません。使える道具: ${[...known].join(', ')}` });
        continue;
      }
      // ★ 12-18: まったく同じ呼び出しは呼ばない (qwen3.5:9b が同じ検索を 6 回くり返して手数切れ)
      const key = callKey(name, args);
      if (called.has(key)) {
        note(n, `さっきと同じ呼び出しなので呼ばない: ${name}`);
        s.tools.push({ name, ok: false, args, head: 'repeat' });
        messages.push({ role: 'tool', tool_name: name, content: `(ハーネスから: さっきと同じ呼び出しです。結果は変わりません。別の言葉・別の道具で探すか、ここまでで分かったことで答えてください)` });
        continue;
      }
      called.add(key);
      kept = null;   // ★ 道具が本当に走ったら、その後の答えを使う (知らない道具・同じ呼び出しのくり返しでは消さない、監査 11 周目)
      try { o.onToolCall?.(name, args); } catch { /* 知らせが落ちても進める */ }
      emit({ kind: 'tool', step: n, name, args });
      try {
        const raw = await raceCancel(o.tools.call(name, args), o.signal);   // ★ 12-30 止めたら走っている道具を待たない
        const out = o.annotate ? o.annotate(name, args, raw) : raw;
        const cut = out.length > maxToolChars ? `${out.slice(0, maxToolChars)}\n…(長いので ${maxToolChars} 字で切りました。全体は ${out.length} 字)` : out;
        s.tools.push({ name, ok: true, chars: out.length, args, head: out.slice(0, 300) });
        messages.push({ role: 'tool', tool_name: name, content: cut });
        const imgs = o.tools.takeImages?.() ?? [];
        emit({ kind: 'result', step: n, name, ok: true, chars: out.length, head: out.slice(0, 300), images: imgs.length });
        if (out.length > maxToolChars) note(n, `${name} の結果が長いので ${maxToolChars} 字で切ってモデルに渡す (全体は ${out.length} 字)`);
        if (imgs.length) {
          messages.push({ role: 'user', content: `(ハーネスから: 道具「${name}」が返した画像 ${imgs.length} 枚を添えます。中身を読んで答えに使ってください)`, images: imgs });
          imagesPending = true;
          note(n, `画像 ${imgs.length} 枚を添える (次の 1 回は ${Math.round(firstStepTimeoutMs / 1000)} 秒まで待つ)`);
        }
      } catch (err) {
        if (err instanceof LhCancelledError || o.signal?.aborted) throw err instanceof LhCancelledError ? err : new LhCancelledError();
        const msg = err instanceof Error ? err.message : String(err);
        s.tools.push({ name, ok: false, args });
        emit({ kind: 'result', step: n, name, ok: false, chars: 0, head: msg.slice(0, 300), images: 0 });
        messages.push({ role: 'tool', tool_name: name, content: `道具「${name}」が失敗しました: ${msg}` });
      }
    }
  }
  return finalAnswer('steps');
}
