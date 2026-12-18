/**
 * LH 段階 2 (docs/18 §7.0) — ① 見立て と ④ 確かめ を、今の v2 (③) の前後に足す。
 *
 * - ① 見立て: 依頼 (直近つき) だけを道具なしのモデルに渡し、「どう読むか・聞き返しが要るか・終わりの条件」を先に書かせる
 * - ③ 進める: v2 そのもの。① の結果は依頼の**後ろに足す** (前を書き換えない、§4.6)
 * - ④ 確かめ: 答えを終わりの条件と突き合わせる。書き直さない (書き直すのは ③)。足りなければ ③ を 1 回だけやり直す
 * ★ 終わりの条件は ① で先に書く (答えを見てから決めると甘くなる、§3)
 * ★ モデルの口 (ask) はこのファイルの外から渡す。段階 2〜3 は Codex の契約・道具なし (12-16 小野さん「A」)、段階 4 で Ollama
 */

export interface Usage { input: number; cached: number; output: number }
export interface AskResult { text: string; usage: Usage | null }
/** モデルの口: 道具なしで 1 回聞き、決まった形 (JSON) の文を返す */
export type Ask = (prompt: string, schema: object, timeoutMs: number) => Promise<AskResult>;

export interface Assessment { reading: string; needs_clarification: boolean; clarification_reason: string; done_when: string[]; steps: '0' | '1' | 'many' }
export interface Check { done: boolean; missing: string[] }

export const ASSESS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reading', 'needs_clarification', 'clarification_reason', 'done_when', 'steps'],
  properties: {
    reading: { type: 'string' },
    needs_clarification: { type: 'boolean' },
    clarification_reason: { type: 'string' },
    done_when: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    steps: { type: 'string', enum: ['0', '1', 'many'] },
  },
} as const;

export const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['done', 'missing'],
  properties: {
    done: { type: 'boolean' },
    missing: { type: 'array', items: { type: 'string' } },
  },
} as const;

export function buildAssessPrompt(request: string): string {
  return [
    'あなたは社内チャットのアシスタントの「見立て」係です。依頼にはまだ答えません。道具は使えません。',
    '下の依頼 (部屋の直近つき) を読んで、次を JSON で返してください。',
    '- reading: 依頼をどう読むか (1 行)',
    '- needs_clarification: 聞き返さないと進められないときだけ true。依頼と直近から読める解釈が 1 つでもあれば false にして、その解釈を reading に書く',
    '  (例: URL だけ → そのページを読んで要点を短くまとめ、できることを添える、と読む)',
    '- clarification_reason: true のときだけ理由。false なら空文字',
    '- done_when: 答えに入っていれば済みと言える項目 (3 つまで、具体的に)。分からないことがある依頼なら「分からないで終わらず、確かめる場所か代わりの手を言う」を入れる',
    '  ★ 依頼・直近・道具で確かめられるか分からない事実 (設定の値・相手の状態など) を「明言する」「断定する」と書かない。「確かめられたらその値、確かめられなければそう言って確かめる場所を言う」と書く (根拠の無い言い切りを求めない)',
    '  ★ 依頼が名指しする日付・名前・物は、あると決めつけない。「12月10日の動画を特定し」のように目標に書かず、「その日付・名前の物があるかを確かめる。無ければ「無い」と言い、近い物を別の物として示す (近い物をその名前で出さない)」と書く',
    '- steps: 道具を使う回数の見込み ("0" / "1" / "many")',
    '',
    '---',
    request,
  ].join('\n');
}

export function buildCheckPrompt(request: string, a: Assessment, answer: string, tools?: string[]): string {
  return [
    'あなたは社内チャットのアシスタントの「確かめ」係です。答えを書き直しません。道具は使えません。',
    '下の「答え」が「終わりの条件」を全部満たしているかを見て、JSON で返してください。',
    '- done: 全部満たしていれば true',
    '- missing: 満たしていない条件 (そのまま写すか、足りない所を短く)',
    '次は満たしていないに数えます: 聞き返しだけで終わっている (依頼から読める解釈があるのに) / 「分からない・確認できない」で終わり、確かめる場所や代わりの手を言っていない',
    '依頼と直近に根拠が無い事実 (設定の値など) を言い切っているときも、満たしていないに数え、missing に「根拠の無い言い切り」と書きます。',
    '  ★ ただし下の「使った道具」があるとき、道具で読んだ値・内容は中身がここに見えなくても根拠ありとみなします。根拠の無い言い切りに数えるのは、道具を使っていない (なし) のに依頼と直近に無い事実を言い切ったときだけです',
    '終わりの条件の言い回しに細かく合わせず、依頼の目的に照らして大事な抜けだけを missing にします (細部の足し忘れで作り直させない)',
    'ただし答えが「添付した・ファイルにした」と言っているとき、添付の中身はここには見えません。中身に関わる条件 (構成・数値の反映など) は満たしたとみなし、見える所 (添付したこと・形) だけで判断します',
    '',
    '## 終わりの条件',
    ...a.done_when.map((c) => `- ${c}`),
    '',
    '## 答え',
    answer,
    ...(tools ? ['', '## 答えを書いた係が使った道具 (ハーネスから)', ...(tools.length ? tools.map((t) => `- ${t}`) : ['- なし (道具を使っていない)'])] : []),
    '',
    '## 依頼 (参考)',
    request,
  ].join('\n');
}

/** ③ に渡す依頼: 元の依頼の後ろに見立てを足す (前は 1 字も変えない) */
export function appendAssessment(request: string, a: Assessment): string {
  return [
    request,
    '',
    '## 見立て (ハーネスから)',
    `- 依頼の読み: ${a.reading}`,
    ...(a.needs_clarification
      ? [`- 聞き返しが要る理由: ${a.clarification_reason}`]
      : ['- 聞き返さずに、この読みで進めてください']),
    '- 答えに入れること:',
    ...a.done_when.map((c) => `  - ${c}`),
  ].join('\n');
}

/**
 * ★ 12-18 案 A: ① をやめたときの決まった終わりの条件。① の指示 (buildAssessPrompt) で毎回書かせていた決まりを、そのまま条件にした
 * (12-16〜17 の数え: ① は平均 9 秒・全体の 13%。短い問いほど効く)
 */
export const FIXED_DONE_WHEN: string[] = [
  '依頼に答えている。聞き返しだけで終わらない (依頼と直近から読める解釈があればそれで進める)。分からないことは「分からない」で終わらず、確かめる場所か代わりの手を言う',
  '依頼が名指しする日付・名前・物は、あるかを確かめてから扱う。無ければ「無い」と言い、近い物は別の物として示す (近い物をその名前で出さない)',
  '確かめられない事実 (設定の値・相手の状態など) を言い切らない。確かめられなければそう言って、確かめる場所を言う',
];

/** 案 A の ③ に渡す依頼: 元の依頼の後ろに前提の決まりを足す (前は 1 字も変えない) */
export function appendPremise(request: string): string {
  return [request, '', '## 進め方 (ハーネスから)', ...FIXED_DONE_WHEN.map((c) => `- ${c}`)].join('\n');
}

export function appendRetry(stagedRequest: string, previous: string, missing: string[]): string {
  return [
    stagedRequest,
    '',
    '## 確かめで足りなかった所 (ハーネスから)',
    ...missing.map((m) => `- ${m}`),
    '',
    '前の答え:',
    previous,
    '',
    '足りない所を満たす答えを、初めから書き直してください (前の答えに触れずに、答えだけを書く)。',
  ].join('\n');
}

function parseJson<T>(text: string): T | null {
  try { return JSON.parse(text) as T; } catch { return null; }
}

export interface StageLine {
  stage: 'assess' | 'run' | 'check';
  attempt?: number;
  seconds: number;
  ok: boolean;
  usage?: Usage | null;
  note?: string;
  result?: unknown;
}

export interface StagedLimits {
  /** 1 便全体の秒数 (§4.3)。★ 12-16 21:41 小野さん「A」: 見立ての見込みで変える */
  lightMs: number;   // 道具 0〜1 回と見た問い
  heavyMs: number;   // 道具を何回も使うと見た問い (スライド・議事録など。③ だけで 170〜280 秒の実測)
  unknownMs: number; // 見立てが無いとき (設計の 240 秒)
  /** ① と ④ の 1 回の時間切れ */
  stageMs: number;
  /** ③ の後に ④ のために残しておく分 */
  checkMs: number;
  /** ④→③ に戻るのに残っていないといけない秒数 */
  reserveMs: number;
}
export const DEFAULT_LIMITS: StagedLimits = { lightMs: 120_000, heavyMs: 360_000, unknownMs: 240_000, stageMs: 20_000, checkMs: 15_000, reserveMs: 60_000 };

export function budgetFor(a: Assessment | null, lim: StagedLimits = DEFAULT_LIMITS): number {
  if (!a) return lim.unknownMs;
  return a.steps === 'many' ? lim.heavyMs : lim.lightMs;
}

export interface RunResult { answer: string | null; timedOut?: boolean }

export interface StagedDeps {
  ask: Ask;
  /** ③: v2 を 1 回流す。budgetMs を過ぎたら止めて { answer: null, timedOut: true } を返す */
  run: (prompt: string, budgetMs: number) => Promise<string | null | RunResult>;
  /** 直前の ③ が使った道具 (途中表示から。無ければ ④ に道具の欄を出さない) */
  toolsOfLastRun?: () => string[];
  now: () => number;
  limits?: StagedLimits;
  /** ★ 12-18 案 A: false なら ① を呼ばず、前提の決まりを ③ に足し、④ は FIXED_DONE_WHEN で確かめる */
  assess?: boolean;
}

function asRunResult(r: string | null | RunResult): RunResult {
  return r !== null && typeof r === 'object' ? r : { answer: r };
}

/**
 * ① → ③ → ④ (→ ③ を 1 回) の順に流す。
 * ① が失敗・時間切れなら見立て無しで ③ (今の v2 と同じ)、④ は飛ばす (終わりの条件が無い)。
 * ④ が失敗・時間切れなら ③ の答えをそのまま出し、記録に「確かめていない」。
 * ★ ③ は枠 (見立ての見込みで 120 / 360 秒) の残りから ④ の分を引いた時間で止める。止めたら答えなし (timedOut)
 */
export async function runStaged(request: string, d: StagedDeps): Promise<{ answer: string | null; timedOut: boolean; lines: StageLine[]; assessment: Assessment | null; check: Check | null }> {
  const lim = d.limits ?? DEFAULT_LIMITS;
  const start = d.now();
  const lines: StageLine[] = [];
  const secs = (t0: number) => Math.round((d.now() - t0) / 100) / 10;

  const noAssess = d.assess === false;

  // ① 見立て (案 A では呼ばない)
  let assessment: Assessment | null = null;
  let t = d.now();
  if (!noAssess) {
    try {
      const r = await d.ask(buildAssessPrompt(request), ASSESS_SCHEMA, lim.stageMs);
      assessment = parseJson<Assessment>(r.text);
      if (assessment && !Array.isArray(assessment.done_when)) assessment = null;
      lines.push({ stage: 'assess', seconds: secs(t), ok: !!assessment, usage: r.usage, ...(assessment ? { result: assessment } : { note: '形が読めない' }) });
    } catch (err) {
      lines.push({ stage: 'assess', seconds: secs(t), ok: false, note: `見立て無しで進める (${err instanceof Error ? err.message : String(err)})` });
    }
  }
  const total = budgetFor(assessment, lim);
  const left = () => total - (d.now() - start);
  // ④ が突き合わせる条件: ① の見立て、案 A なら決まった条件
  const conditions: Assessment | null = noAssess
    ? { reading: '', needs_clarification: false, clarification_reason: '', done_when: FIXED_DONE_WHEN, steps: 'many' }
    : assessment;

  // ③ 進める
  const staged = noAssess ? appendPremise(request) : assessment ? appendAssessment(request, assessment) : request;
  t = d.now();
  const first = asRunResult(await d.run(staged, Math.max(left() - lim.checkMs, 0)));
  let answer = first.answer;
  lines.push({ stage: 'run', attempt: 1, seconds: secs(t), ok: answer !== null, ...(first.timedOut ? { note: `時間切れで止めた (枠 ${total / 1000} 秒)` } : {}) });
  if (first.timedOut) return { answer: null, timedOut: true, lines, assessment, check: null };
  if (!conditions || answer === null || conditions.done_when.length === 0) return { answer, timedOut: false, lines, assessment, check: null };

  // ④ 確かめ (→ ③ を 1 回まで)
  let check: Check | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    t = d.now();
    try {
      const r = await d.ask(buildCheckPrompt(request, conditions, answer as string, d.toolsOfLastRun?.()), CHECK_SCHEMA, lim.stageMs);
      check = parseJson<Check>(r.text);
      lines.push({ stage: 'check', attempt, seconds: secs(t), ok: !!check, usage: r.usage, ...(check ? { result: check } : { note: '形が読めない・確かめていない' }) });
    } catch (err) {
      check = null;
      lines.push({ stage: 'check', attempt, seconds: secs(t), ok: false, note: `確かめていない (${err instanceof Error ? err.message : String(err)})` });
    }
    if (!check || check.done || attempt === 2) break;
    const rest = left();
    if (rest < lim.reserveMs) {
      lines.push({ stage: 'run', attempt: 2, seconds: 0, ok: false, note: `時間が足りないので作り直さない (残り ${Math.round(rest / 1000)} 秒)` });
      break;
    }
    t = d.now();
    const again = asRunResult(await d.run(appendRetry(staged, answer as string, check.missing), rest - lim.checkMs));
    lines.push({ stage: 'run', attempt: 2, seconds: secs(t), ok: again.answer !== null, ...(again.timedOut ? { note: '時間切れで止めた (前の答えを出す)' } : {}) });
    if (again.answer === null) break;   // 作り直しが失敗・時間切れなら前の答えを出す
    answer = again.answer;
  }
  return { answer, timedOut: false, lines, assessment, check };
}
