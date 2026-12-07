/**
 * Agent Router
 * 第1段: ルールベース分類
 * 第2段: GPT-5.4-mini による意図分類
 */
import OpenAI from 'openai';
import * as config from '../config.mts';
import { logger } from '../lib/logger.mts';
import { errorText } from '../lib/logFormat.mts';

interface RouteResult {
  tier: string;
  prompt?: string;
  response?: string;
  provider?: string;
}

// ★ 振り分けは短い判定なので 30 秒・やり直し 1 回 (改善ループ 14 回目。SDK の既定は 10 分 × やり直し 2 回)
const openai = new OpenAI({ apiKey: config.OPENAI_API_KEY, timeout: 30_000, maxRetries: 1 });

// 挨拶パターン
// ★ あいさつ「だけ」の文に限る (文末まで一致)。以前は先頭一致だけで見ていて、
//   「お疲れ様です。昨日の売上を教えて」のような、あいさつで始まる依頼を定型文だけ返して捨てていた (2026-12-04 監査 2)
const GREETING_TAIL = '[!！。、〜~ーっ\\s]*$';
const GREETING_PATTERNS: Array<{ pattern: RegExp; response: string }> = [
  { pattern: new RegExp('^(こんにちは|こんばんは|おはよう(ございます)?)' + GREETING_TAIL, 'i'), response: 'こんにちは！何かお手伝いできることはありますか？' },
  { pattern: new RegExp('^(おつかれ|お疲れ)(さま|様)?(です|でした|っす)?' + GREETING_TAIL, 'i'), response: 'お疲れ様です！何かありましたら聞いてください。' },
  { pattern: new RegExp('^(ありがとう|ありがと)(ございます|ございました|です|ね)?' + GREETING_TAIL, 'i'), response: 'どういたしまして！他にも何かあればお気軽にどうぞ。' },
  { pattern: /^(やあ|ヤッホー|よう|ハロー)$/i, response: 'こんにちは！今日はどんなお手伝いをしましょうか？' },
  { pattern: /^(hello|hi)$/i, response: 'こんにちは！今日はどんなお手伝いをしましょうか？' },
];

// Deep に回す規則（複雑なタスクのみ。ファイル操作はLightのMCPで対応）
// ★ 語の一部一致 (includes) をやめ、「プログラムの仕事を頼んでいる形」だけを拾う (2026-12-04 監査 8)。
//   以前は「商品コード 123 の在庫は？」「QRコードを作って」「設計事務所の電話番号」「お客様のレビューを見て」が Deep に回った
//   (Deep は遅く、その部屋の次の依頼を待たせる)。ここで拾わなかった依頼は次の段 (LLM の分類) が決める
const DEEP_PATTERNS: RegExp[] = [
  /(?<!QR|バー|商品|顧客|品番|郵便|社員|部品|型式)コード[^。\n]{0,8}(書|直|修正|生成|作成|実装|レビュー|リファクタ|デバッグ)/i,
  /リファクタ/,
  /デバッグ/,
  /プルリクエスト/,
  /(?<![A-Za-z])PR(?![A-Za-z])/,
  /レビュー(して|を?お願い|を?頼)/,
  /(実装|設計)(して|を?お願い|を?頼|する)/,
  /レポート作成/,
  /戦略/,
];

// ★ #567 読んでまとめる依頼は light (Deep より速く、道具で部屋を読めば足りる)
const LIGHT_SUMMARY_PATTERN = /議事録|要約|まとめて|一覧に|整理して/;

// ★ #645 画像を作る依頼は light (generate_and_send_image で 1 枚ずつ投稿する)。
//   Deep (codex) は内蔵の画像生成で全部作ってから投稿しようとし、2026-11-05 に 16 枚の依頼が 9 枚目で 8 分に切れて投稿 0 枚だった。
//   LLM の分類は同じ種類の依頼を Deep と Light に揺れたので、規則で決める
const LIGHT_IMAGE_GEN_PATTERN = /(画像|イラスト|スタンプ|アイコン|ロゴ|絵)[^。\n]{0,20}(作|生成|描|書いて)/;

/**
 * 先頭の @mention を除去する。
 *
 * Tealus の bot は group room で `@<bot_name>` mention 付きで呼ばれる
 * (DM は mention 不要)。mention が prefix 判定の前に居ると
 * `@アシスタント /light2 hello` のような入力で `/light2` 検出が失敗し、
 * LLM 振り分けに fallback して v1 に流れてしまう (実機 #258 dogfood で発覚)。
 *
 * 1 個以上の `@<word> ` を strip して実 content に対して prefix /
 * 挨拶 / DEEP_PATTERNS 判定を行う。
 *
 * 例:
 *   "@アシスタント /light2 hello"        → "/light2 hello"
 *   "@user1 @bot /deep refactor"        → "/deep refactor"
 *   "@cc-tealus こんにちは"              → "こんにちは"
 */
function stripLeadingMentions(content: string): string {
  return content.trim().replace(/^(?:@\S+\s+)+/, '');
}

/**
 * 第1段: ルールベース分類
 */
function classifyByRules(content: string): RouteResult | null {
  const trimmed = stripLeadingMentions(content);

  // /deep コマンド
  if (trimmed.startsWith('/deep ')) {
    return { tier: 'deep', prompt: trimmed.slice(6).trim() };
  }

  // /light コマンド
  if (trimmed.startsWith('/light ')) {
    return { tier: 'light', prompt: trimmed.slice(7).trim() };
  }

  // /light2 は /light の別名 (2026-12-04 見直し B-8)。以前は設定によらず v2 に流す別の道だったが、既定が v2 になって同じ動きだった。
  // 打つ習慣の人のため名前だけ残す (どの Light を使うかは AGENT_LIGHT_BACKEND で決まる)
  if (trimmed.startsWith('/light2 ')) {
    return { tier: 'light', prompt: trimmed.slice(8).trim() };
  }

  // 挨拶パターン
  for (const { pattern, response } of GREETING_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { tier: 'router', response };
    }
  }

  // ★ #567 読んでまとめる依頼 (議事録・一覧・要約・まとめ・整理) は light。Deep キーワードより先に見る
  //   以前は LLM が「部屋の履歴を読んで一覧に」「動画から議事録」を Deep に回し、利用者が /light を付けて出し直していた (Deep 4 件中 2 件)
  if (LIGHT_SUMMARY_PATTERN.test(trimmed) || LIGHT_IMAGE_GEN_PATTERN.test(trimmed)) {
    return { tier: 'light', prompt: trimmed };
  }

  // Deep キーワード
  for (const pattern of DEEP_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { tier: 'deep', prompt: trimmed };
    }
  }

  // 判定不能
  return null;
}

/**
 * 第2段: LLM による分類
 */
/** temperature を断ったモデルの名前 (gpt-5 系の一部は既定値しか受け付けない)。断られたら次からは付けない (2026-12-07) */
const noTemperatureModels = new Set<string>();

async function classifyByLLM(content: string): Promise<RouteResult> {
  try {
    const model = config.AGENT_ROUTER_MODEL;
    const ask = (withTemperature: boolean) => openai.chat.completions.create({
      model,
      messages: [
        {
          role: 'system',
          content: `あなたはタスク分類器です。ユーザーの入力を分析し、"light" または "deep" のいずれかだけを返してください。

light: 簡単な質問、検索、翻訳、要約、計算、数値処理、データ分析、グラフ生成、ファイル一覧・読み書き、日常的なタスク（1〜数ステップ）
deep: 複雑なコード生成・リファクタリング・デバッグ、長いワークフロー、戦略立案

1単語だけ返してください。`,
        },
        { role: 'user', content },
      ],
      // #256: max_tokens は新 model (o1/o3/gpt-5 系) で reject される、
      // max_completion_tokens に rename。旧 model (gpt-4o 系) も両対応。
      max_completion_tokens: 10,
      ...(withTemperature ? { temperature: 0 } : {}),
    });
    let response;
    try {
      response = await ask(!noTemperatureModels.has(model));
    } catch (err) {
      // ★ temperature を断られたときだけ、外してやり直す。それまでは毎回 400 で、振り分けが効かず全部 Light になっていた
      if (noTemperatureModels.has(model) || !/temperature/i.test(errorText(err))) throw err;
      noTemperatureModels.add(model);
      logger.warn(`Router: ${model} は temperature を受け付けないので、付けずに送ります`);
      response = await ask(false);
    }

    const tier = response.choices[0]?.message?.content?.trim().toLowerCase();
    if (tier === 'deep') {
      return { tier: 'deep', prompt: content };
    }
    return { tier: 'light', prompt: content };
  } catch (err) {
    logger.error(`Router LLM error: ${errorText(err)}`);
    // フォールバック: Lightに振る
    return { tier: 'light', prompt: content };
  }
}

/**
 * Deep agent の可用性に応じて tier を変換する。
 * provider (#276) に応じた CLI availability を check する:
 *   - DEEP_AGENT_PROVIDER='claude' (default): config.DEEP_AVAILABLE
 *   - DEEP_AGENT_PROVIDER='codex':           config.DEEP_CODEX_AVAILABLE
 *
 * 可用性なし時:
 *   - isExplicitDeep (/deep 指定) → 'unavailable' に変換 (dispatcherが説明メッセージを返す、provider field 付き)
 *   - それ以外 (キーワード/LLM) → 'light' に silent fallback
 */
function applyDeepAvailability(result: RouteResult, isExplicitDeep: boolean): RouteResult {
  const provider = config.DEEP_AGENT_PROVIDER || 'claude';
  const available = provider === 'codex' ? config.DEEP_CODEX_AVAILABLE : config.DEEP_AVAILABLE;

  if (available) return result;
  if (result.tier !== 'deep') return result;

  if (isExplicitDeep) {
    return { ...result, tier: 'unavailable', provider };
  }
  logger.debug(`Router: deep fallback to light (${provider} CLI unavailable)`);
  return { ...result, tier: 'light' };
}

/**
 * 統合ルーティング: 第1段 → 第2段
 */
async function route(content: string): Promise<RouteResult> {
  const stripped = stripLeadingMentions(content);
  const isExplicitDeep = stripped.startsWith('/deep ');

  // 第1段: ルールベース
  const ruleResult = classifyByRules(content);
  if (ruleResult) {
    const adjusted = applyDeepAvailability(ruleResult, isExplicitDeep);
    logger.debug(`Router (rules): ${adjusted.tier}`);
    return adjusted;
  }

  // 第2段: LLM分類 (mention 除去後の content で intent 判定して noise 排除)
  const llmResult = await classifyByLLM(stripped);
  // LLM 経由は明示指定ではないので silent fallback のみ
  const adjusted = applyDeepAvailability(llmResult, false);
  logger.debug(`Router (LLM): ${adjusted.tier}`);
  return adjusted;
}

export {
  classifyByRules,
  classifyByLLM,
  route,
  applyDeepAvailability,
  stripLeadingMentions,
};
