/**
 * LH 段階 4 1 周目 (12-18) — ③ をローカルのモデル (Ollama) で回す。部品をつなぐだけ:
 * モデルの口 (modelPort) + 道具の橋 (toolBridge) + 自前のループ (localLoop)。
 *
 * ★ 前置きは v2 の全文を使わず、短い専用のもの (12-18 fable 監査 C)。v2 の決まり (CORE_RULES) は Codex の道具の呼び方
 *   (mcp__tealus__… など) で書かれていて、Ollama の道具の欄と食い違う。docs/18 §2 の「写しを作らない」とずれるので
 *   このファイル 1 か所に置き、段階 5 の前に CORE_RULES を切り分ける (docs/18 §7 の段階 4 に書いた)
 * ★ 前提の決まりは案 A と同じ文 (stages の FIXED_DONE_WHEN) を使う
 * ★ 道具の子は便ごとに起こし、終わったら (失敗でも) 閉じる (§4.7)
 */
import { FIXED_DONE_WHEN } from './stages.mts';
import { todayLine } from '../lib/todayLine.mts';
import { runLocalLoop, type LoopResult } from './localLoop.mts';
import type { ModelPort } from './modelPort.mts';
import type { Bridge } from './toolBridge.mts';

export const LOCAL_MODEL = 'gemma4:e4b';
/** ★ 12-18: 試すモデルを替える (小野さん「qwen3.5 も取り寄せていい」)。既定は LOCAL_MODEL */
export function localModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.LH_LOCAL_MODEL?.trim() || LOCAL_MODEL;
}
export const LOCAL_NUM_CTX = 32_768;
/** 12-18: 道具を呼ばずに答えたときの促し (localLoop の nudge)。★ 5 回目: 例に search_messages だけを挙げていたら、社内 DB の問いでも投稿を検索した → 両方を挙げる */
export const LOCAL_NUDGE = 'まだ道具で確かめていません。答える前に、依頼に合う道具を呼んで確かめてください (投稿なら search_messages、社内 DB なら execute_sql)。確かめる必要が本当に無いときだけ、そのまま答えを書いてください。';

/**
 * ★ 12-18 local 2 回目: gemma4:e4b は「依頼の投稿 ID」を読むべき投稿と取り違え、get_message_edit_history に渡す (10 問中 4 問)。
 * 依頼そのものは前置きに全文あるので、ローカルに渡す文からはこの ID だけを外す (v2 に渡す文は変えない)
 */
export function stripRequestId(request: string): string {
  // ★ 6 回目: 直近の一覧の「id=<依頼の ID> ★今回の依頼」も読みに行った → こちらも外す
  return request.replace(/、依頼の投稿 ID: [^、\n]+/, '').replace(/ id=\S+ (★今回の依頼)/, ' $1');
}

export function localSystemPrompt(now: Date = new Date(), toolNames: string[] = []): string {
  return [
    'あなたは社内チャット Tealus のアシスタントです。依頼した人に、日本語で短く答えます。',
    todayLine(now),
    '',
    '## 進め方',
    '- 部屋の投稿・添付・過去の話は、言う前に道具で確かめる',
    '- 投稿の全文や動画・音声の文字起こしは get_message_edit_history で読める (検索の結果は抜粋だけ)',
    '- 画像の中身は見られない。画像を読む必要がある依頼は、見られないと書き、画像に添えられた文や文字起こしで分かることだけを言う',
    ...FIXED_DONE_WHEN.map((c) => `- ${c}`),
    '- 道具の結果に無いことを作らない。数字・名前・日付は道具の結果か依頼に出てきたものだけを使う',
    '- 答えは結論から。長い説明・前置き・道具の使い方の説明は書かない',
    // ★ 12-18 local 3 回目: DB の道具 (説明は英語) を見せても「社内 DB に入れない」と答えた (2/2) → 道具があるときだけ 1 行
    ...(toolNames.includes('execute_sql') ? ['- 社内 DB (商品・在庫・入荷など) は道具で読める: search_objects で表と列を探し、execute_sql で SELECT を流す (読むだけ)。社内 DB の話は投稿を検索せず、こちらを使う'] : []),
  ].join('\n');
}

export interface LocalRunResult { answer: string | null; loop: LoopResult; model: string; refused: string[]; /** モデルに見せた道具の名前 */ shown?: string[] }

export async function runLocalAnswer(o: {
  request: string;
  port: ModelPort;
  openBridge: () => Promise<Bridge>;
  now?: () => number;
  date?: Date;
  /** ★ 12-18 A: 前置きの後ろに足す知識 (社内 DB の話のときの organon の SQL の手引き。v2 と同じ条件で本体側が決める) */
  knowledge?: string;
}): Promise<LocalRunResult> {
  const bridge = await o.openBridge();
  try {
    const loop = await runLocalLoop({
      system: localSystemPrompt(o.date ?? new Date(), bridge.specs.map((t) => t.function.name)) + (o.knowledge ?? ''),
      request: stripRequestId(o.request),
      port: o.port,
      tools: bridge,
      now: o.now ?? (() => Date.now()),
      maxToolChars: 4_000,
      nudge: LOCAL_NUDGE,
      maxNudges: 2,
      instructionsAfterRequest: true,   // 12-18 fable B: 8 手 × 約 2,400 トークン + 前置きで 32k に収まる見積もり
    });
    return { answer: loop.answer, loop, model: o.port.model, refused: [...bridge.refused], shown: bridge.specs.map((t) => t.function.name) };
  } finally {
    await bridge.close();
  }
}
