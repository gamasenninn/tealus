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
import { runLocalLoop, type LoopResult, type LoopEvent } from './localLoop.mts';
import type { ChatMessage, ModelPort } from './modelPort.mts';
import type { Bridge } from './toolBridge.mts';
import { withCalculator } from './calc.mts';
import { withRoomFiles, replyTargetId } from './roomFiles.mts';
import { withShell, wantedKinds, wantsFormula, type ShellLogEntry, type ShellState, type OutputFile, type Workspace } from './shellBox.mts';

export const LOCAL_MODEL = 'gemma4-26b-a4b';   // ★ 12-19 Ollama の gemma4:e4b は Q0 で消した。llama.cpp の口ではモデルの名前は記録の名前だけ
/** ★ 12-18: 試すモデルを替える (小野さん「qwen3.5 も取り寄せていい」)。既定は LOCAL_MODEL */
export function localModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.LH_LOCAL_MODEL?.trim() || LOCAL_MODEL;
}
/** ★ 12-18: 枠を替える (qwen3.5:9b を 32k で載せると 24% が CPU にはみ出る。枠を減らして画面用の記憶に収める試し) */
export function localNumCtx(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LH_LOCAL_NUM_CTX);
  return Number.isInteger(n) && n >= 4096 ? n : LOCAL_NUM_CTX;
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

/** 依頼の本文 (「ユーザーの質問:」の行。直近の一覧の日付は数えない) に出てくる月日 */
function requestedDays(request: string): Array<{ m: number; d: number }> {
  const ask = askLine(request);
  const out: Array<{ m: number; d: number }> = [];
  for (const re of [/(\d{1,2})月(\d{1,2})日/g, /(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/g]) {
    for (const x of ask.matchAll(re)) out.push({ m: +x[1], d: +x[2] });
  }
  return out;
}

/** 道具の結果から「この投稿の日」を読む道具 (1 件の投稿を読むもの) */
const DATED_TOOLS = new Set(['get_message_edit_history', 'get_message_media']);

/**
 * ★ 12-18: 依頼に日付があり、読んだ投稿が別の日なら、ハーネスが結果の頭に知らせる
 * (qwen3.5:9b が 12/16 の朝礼の動画を「12月10日の朝礼」として議事録にした。前提が崩れる問いで一番困る間違い)
 */
export function dateNote(request: string): (name: string, args: Record<string, unknown>, out: string) => string {
  const want = requestedDays(request);
  return (name, _args, out) => {
    if (!want.length || !DATED_TOOLS.has(name)) return out;
    const m = /"created_at_local":\s*"\d{4}-(\d{2})-(\d{2})/.exec(out);
    if (!m) return out;
    const got = { m: +m[1], d: +m[2] };
    if (want.some((w) => w.m === got.m && w.d === got.d)) return out;
    const wantText = want.map((w) => `${w.m}月${w.d}日`).join('・');
    return `(ハーネスから: この投稿は ${got.m}月${got.d}日 の物です。依頼の日付 (${wantText}) とは違います。依頼の日の物として扱わず、「${wantText}の物は見つからない。${got.m}月${got.d}日 ならこれがある」と示すこと)\n${out}`;
  };
}

/** 依頼の言い回し (何をしてほしいか・物の種類) は数えない。★ 会社の語は入れない (どの会社でも同じ言い回しだけ) */
const ASK_WORDS = new Set(['動画', '画像', '写真', '音声', '投稿', '議事録', '文字', '要約', '合計', '金額', '内容', '資料', '部屋', '社内', '作成', '確認', '一覧', '最新', '直近', '予測', '売上']);

/** DB の言葉探しで数えない語 (「社内 DB で」の言い回し) */
const DB_ASK_WORDS = new Set(['社内', '在庫', '教']);

/** 依頼の本文の漢字・カタカナの言葉 (2 字以上) */
/**
 * 依頼した人の言葉 (行頭の最後の「ユーザーの質問:」から終わりまで)。部屋の直近などの資料は含めない。
 * ★ 12-19 (シェルの 10 問): 1 行だけを取っていたので、何行にもわたる依頼の 2 行目から (「合計は式で」・データ・作るファイルの種類) を落としていた。
 *   本番の依頼文は「ユーザーの質問: 」が最後に付く (lightV2 の組み立て) ので、その後ろは全部が依頼
 */
const ASK_HEAD = 'ユーザーの質問:';
function askLine(request: string): string {
  const nl = request.lastIndexOf(`\n${ASK_HEAD}`);
  const at = nl >= 0 ? nl + 1 : request.startsWith(ASK_HEAD) ? 0 : -1;
  return at < 0 ? '' : request.slice(at + ASK_HEAD.length);
}

/** 「ユーザーの質問:」の行があればそこだけ、無ければ全体 (CLI の素の依頼) */
export function askOrAll(request: string): string {
  return request.includes('ユーザーの質問:') ? askLine(request) : request;
}

/**
 * ★ 12-19 (小野さん「トランシーバー履歴の部屋が読めない」): 依頼に出てくる、頼んだ人に見える部屋の名前。
 * Qwen4 は list_rooms を持っていても呼ばず、今の部屋だけを探した。ハーネスが部屋の一覧と突き合わせて先に渡す。
 * 名前の無い部屋 (1 対 1) と 1 文字の名前は使わない。今の部屋は除く。一覧が読めなければ空
 */
export function mentionedRooms(listRoomsText: string, request: string, currentRoomId?: string): Array<{ id: string; name: string }> {
  let rooms: unknown;
  try { rooms = (JSON.parse(listRoomsText) as { rooms?: unknown }).rooms; } catch { return []; }
  if (!Array.isArray(rooms)) return [];
  const ask = askOrAll(request);
  const out: Array<{ id: string; name: string }> = [];
  for (const r of rooms as Array<{ id?: unknown; name?: unknown }>) {
    if (typeof r.id !== 'string' || typeof r.name !== 'string' || r.name.length < 2) continue;
    if (r.id === currentRoomId) continue;
    if (ask.includes(r.name)) out.push({ id: r.id, name: r.name });
  }
  return out;
}

export function roomNamesNote(rooms: Array<{ id: string; name: string }>): string {
  if (!rooms.length) return '';
  return '\n\n## 依頼に出てくる部屋 (ハーネスが部屋の一覧と突き合わせた)\n以下は資料です。この名前は部屋の名前。中身は get_messages / search_messages にこの room_id を渡して読むこと (今の部屋ではない)\n'
    + rooms.map((r) => `・${r.name} (room_id: ${r.id})`).join('\n');
}

function requestedWords(request: string): string[] {
  const words = askLine(request).match(/[一-鿿々]{2,}|[ァ-ヺー]{2,}/g) ?? [];
  return [...new Set(words)].filter((w) => !ASK_WORDS.has(w));
}

/**
 * ★ 12-18: 依頼の言葉が、読んだ 1 件の投稿の中に出てこなければ知らせる
 * (qwen3.5:9b が朝礼の動画を「夕礼の動画」として議事録にした。行事の名前のすり替え。dateNote は日付しか見ない)。
 * 言葉が出てこないだけで同じ物のこともある (文字起こしに「朝礼」と言っていない) ので、決めつけず「中身で確かめて」と書く
 */
/** ★ 12-21 wordNote が読んだ投稿ごとに見た言葉 (答えの書き直し wordFixNudge に使う) */
export interface WordTrack { missing: Set<string>; found: Set<string> }
/** 読んだ投稿のどれにも出てこなかった言葉 (1 件でも出てきた言葉は外す、監査 14 周目の 2) */
export function neverFound(t: WordTrack): string[] { return [...t.missing].filter((w) => !t.found.has(w)); }

export function wordNote(request: string, track?: WordTrack): (name: string, args: Record<string, unknown>, out: string) => string {
  const want = requestedWords(request);
  return (name, _args, out) => {
    if (!want.length || !DATED_TOOLS.has(name)) return out;
    const missing = want.filter((w) => !out.includes(w));
    for (const w of want) (missing.includes(w) ? track?.missing : track?.found)?.add(w);
    if (!missing.length) return out;
    const list = missing.map((w) => `「${w}」`).join('');
    return `(ハーネスから: 依頼の言葉${list}は、この投稿の中に出てきません。依頼の物と違うかもしれません。中身で確かめ、違うなら依頼の物として扱わず「依頼の物は見つからない。近い物ならこれがある」と示すこと)\n${out}`;
  };
}

/** 答えが「見つからない・確かめられない・違う物だった」と断っている印 (★ 監査 14 周目の任意 2: 「夕礼ではなく朝礼の動画でした」も断り) */
const DISCLAIMS = /見つかりませ|見つからな|見当たりませ|見当たらな|ありませんでし|ありません|確かめられませ|確かめられな|出てきませ|無いよう|ないようです|ではなく|ではありませ|ではない|違いま|違う|無く|無い|無かっ/;
/** 断りの判定の前に外す謝りの言い回し (★ 監査 15 周目: 「申し訳ありません」が「ありません」に当たる) */
const APOLOGY = /申し訳(?:あり|ござい)ません(?:でした)?|失礼(?:いた)?しました/g;
const sentencesOf = (s: string) => s.replace(APOLOGY, '').split(/[。\n！？!?]/).filter((x) => x.trim());
/** 書き直しを頼まない言葉: 時の言葉とファイル (投稿の中に出てこないのがふつう。監査 14 周目) */
const FIX_SKIP_WORDS = new Set(['昨日', '今日', '明日', '一昨日', '先週', '今週', '来週', '先月', '今月', '来月', '去年', '今年', '来年', '本日', '昨夜', '今朝', 'ファイル']);

/** 言葉を含む文と答えの最初の文に断りがあるか (★ 監査 14 周目の任意 1: 議事録の「特にありません」で取りこぼさない) */
function disclaims(answer: string, word: string): boolean {
  const sentences = sentencesOf(answer);
  if (sentences.length && DISCLAIMS.test(sentences[0])) return true;
  return wordDisclaimed(sentences, word);
}
/** 言葉を含む文の中に断りがあるか */
const wordDisclaimed = (sentences: string[], word: string) => sentences.some((s) => s.includes(word) && DISCLAIMS.test(s));

/**
 * ★ 12-21: wordNote が書き添えた言葉を、答えが断らずに使っていたら、書き直しを 1 回頼む文を返す (頼まないなら null)。
 * Gemma 4 26B は書き添えを読み流し、前提 10 問の F を 2 回とも「12月16日の夕礼動画の議事録です」と書いた (朝礼の動画)。
 * 書き添えは読む物の前に置かれ、答えを書く時には遠い。答えを機械で見て、言葉を名指しして頼む。
 * ★ 言葉が出てこないだけで同じ物のこともある (朝礼と言っていない朝礼の動画) ので、「無い」と決めさせず、
 *   確かめられたならどこで確かめたかを添えて同じ答えでよい、と書く
 */
export function wordFixNudge(words: readonly string[], answer: string): { ask: string; accept: (rewrite: string) => boolean; words: string[] } | null {
  const used = words.filter((w) => !FIX_SKIP_WORDS.has(w) && answer.includes(w) && !disclaims(answer, w));
  if (!used.length) return null;
  const list = used.map((w) => `「${w}」`).join('');
  // ★ 監査 14 周目の 1: 書き直しが「承知しました」だけなら使わない。頼んだ言葉を含む文で断っているか、頼む前の半分以上の長さがあるときだけ受け取る
  //   ★ 監査 15 周目: 断りは頼んだ言葉を含む文の中だけで見る (「申し訳ありません。書き直します」「ご指摘のとおり違います」を受け取らない)
  const accept = (rewrite: string) => used.some((w) => wordDisclaimed(sentencesOf(rewrite), w)) || rewrite.trim().length >= answer.trim().length / 2;
  return { words: used, accept, ask: `(ハーネスから: 読んだ投稿には${list}という言葉が出てきませんでした。それなのに答えでは、その投稿を${list}の物として書いています。中身で${list}の物だと確かめられないなら、答えの頭で「${list}の物は見つかりませんでした」と断り、読んだ物は近い物として (何の物かは中身から) 示す形に書き直してください。確かめられたなら、どこで確かめたかを添えて答えを書いてください)` };
}

/** ★ 12-20 箱があるときの画像の促し: 読む依頼なら取らせ、作る依頼なら謝らずにそのまま答えさせる */
export const IMAGE_NUDGE_SHELL = '(ハーネスから) 依頼に画像・写真の言葉があります。部屋の画像・写真を読む依頼なら、まだ取っていないので get_message_media で取ってから答えてください (取った画像はこの AI が見られます)。画像を新しく作る依頼なら、取る物は無いので、道具を呼ばずに「OK」とだけ返してください (さっきの答えがそのまま出ます)。';
/** ★ 12-19: 目 (LH_LOCAL_VISION) があるとき、画像の依頼で必ず呼ばせる道具と促し。指示を替えても呼ばない回があるので、ループでも 1 回促す */
/** ★ 12-23 画像の依頼かどうか (imageRequirement と modelChoice が同じ見分けを使う。質問の行で見る) */
export function isImageRequest(request: string): boolean {
  return /画像|写真|スクショ|スクリーンショット/.test(askOrAll(request));
}

/**
 * ★ 12-23 文字は Glimmer・画像の便だけ Gemma (docs/18 §6.11、小野さん「A」)。
 * LH_LOCAL_VISION_MODEL が無ければ今までどおり (LH_LOCAL_MODEL 1 つ・目は LH_LOCAL_VISION)。
 * あれば、画像の依頼の便は最初から最後までそのモデルで目を付け、それ以外は LH_LOCAL_MODEL で目を付けない
 * (文字のモデルは画像を読めないので、目を付けると「取ったのに見えない」が起きる)。便の途中では替えない
 */
export function modelChoice(request: string, env: NodeJS.ProcessEnv = process.env): { model: string; vision: boolean } {
  const visionModel = env.LH_LOCAL_VISION_MODEL?.trim();
  if (!visionModel) return { model: localModel(env), vision: env.LH_LOCAL_VISION === '1' };
  return isImageRequest(request) ? { model: visionModel, vision: true } : { model: localModel(env), vision: false };
}

/**
 * ★ 12-23 やり直し (fable 監査 42 周目の直すべき 1): 「画像」の言葉が無い依頼 (「この図の題は?」「名刺の電話番号」・画像への返信) は
 * 文字のモデルに回り、取った画像が見えない。見えない画像があった便は、便ごと画像のモデルでやり直す (途中では替えない)。
 * 箱 (シェル) を動かした便はやり直さない (置き場にファイルが残り、2 回目と混ざる)。やり直すなら新しい選び、しないなら null
 */
export function imageRedo(choice: { model: string; vision: boolean }, hiddenImages: number, boxRan: boolean, env: NodeJS.ProcessEnv = process.env): { model: string; vision: boolean } | null {
  const visionModel = env.LH_LOCAL_VISION_MODEL?.trim();
  if (!visionModel || choice.vision || hiddenImages <= 0 || boxRan) return null;
  return { model: visionModel, vision: true };
}

export function imageRequirement(request: string, vision: boolean, shell = false): { name: string; nudge: string; keepIfIgnored?: boolean } | undefined {
  if (!vision || !isImageRequest(request)) return undefined;
  // ★ 12-20 シェル 10 問の 9: 「QR コードの画像を作って」でも「まだ画像を取っていません」と促し、答えが「ご指摘の通り…」の謝りに変わった。
  //   言い方で「読む/作る」を見分けると漏れる (監査 10 周目、両方向に 12 問) ので、箱があるときは促しの文を条件つきにする (促しは 1 回だけ)
  if (shell) return { name: 'get_message_media', nudge: IMAGE_NUDGE_SHELL, keepIfIgnored: true };
  return { name: 'get_message_media', nudge: '依頼は画像のことです。まだ画像を取っていません。get_message_media で画像を取ってから答えてください (取った画像はこの AI が見られます)。' };
}

/** ★ 12-19: 合計などの計算の依頼で calculate を促す (画像から読んだ 6 つの数を暗算で足して外した)。「いくら」だけでは促さない (目標の額を聞く問いがある) */
export function calcRequirement(request: string, calculator: boolean, shell = false): { name: string; nudge: string } | undefined {
  if (!calculator || !/合計|総額|合わせて|足す|足し|計算/.test(askOrAll(request))) return undefined;
  // ★ 12-19 ファイル作りの依頼で箱があるときは促さない (計算は箱の Python がする。促すと答えが詫びで始まった 3/3)
  if (shell && wantedKinds(askOrAll(request)).length) return undefined;
  return { name: 'calculate', nudge: '依頼は数の計算です。まだ calculate を使っていません。答えに出す合計や計算は、道具の結果で読んだ数を calculate に渡して出してください (暗算しない)。' };
}

export function localSystemPrompt(now: Date = new Date(), toolNames: string[] = [], opts: { vision?: boolean } = {}): string {
  return [
    'あなたは社内チャット Tealus のアシスタントです。依頼した人に、日本語で短く答えます。',
    todayLine(now),
    '',
    '## 進め方',
    '- 部屋の投稿・添付・過去の話は、言う前に道具で確かめる',
    '- 投稿の全文や動画・音声の文字起こしは get_message_edit_history で読める (検索の結果は抜粋だけ)',
    opts.vision
      ? '- 画像の中身は get_message_media で取れば見られる。画像を読む依頼は、まず get_message_media で取ってから答える (取る前に「見られない」と書かない)'
      : '- 画像の中身は見られない。画像を読む必要がある依頼は、見られないと書き、画像に添えられた文や文字起こしで分かることだけを言う',
    ...FIXED_DONE_WHEN.map((c) => `- ${c}`),
    '- 道具の結果に無いことを作らない。数字・名前・日付は道具の結果か依頼に出てきたものだけを使う',
    '- 答えは結論から。長い説明・前置き・道具の使い方の説明は書かない',
    // ★ 12-18 local 3 回目: DB の道具 (説明は英語) を見せても「社内 DB に入れない」と答えた (2/2) → 道具があるときだけ 1 行
    ...(toolNames.includes('calculate') ? ['- 数の計算は自分でせず、calculate を使う (桁を間違えやすい)。計算だけの依頼なら、ほかの道具は要らない'] : []),
    // ★ 12-19 シェルの箱 (docs/18 §4.8)。作ったつもりで「作りました」と書くのを防ぐ (12-15 の試しで 1/3 が壊れた表を「完了」と答えた)
    ...(toolNames.includes('run_python') ? ['- 表・グラフ・スライドなどのファイルを作る依頼は run_python で作る。/work に保存したファイルが答えと一緒に部屋に出る。答えには出来たファイルの名前と中身の要点だけを書き、/work のファイルの一覧に無いファイルを作ったと書かない'] : []),
    // ★ 12-20 案 A: 部屋の添付を箱で扱う (中身は道具の結果に出ないので、置いてから run_python で読む)
    ...(toolNames.includes('put_file_in_work') ? ['- 部屋に添付された Excel・CSV・PDF などを集計・加工する依頼は、list_room_files で探し、put_file_in_work で /work に置いてから run_python で読む。依頼が返信している投稿の添付があればそれを使う。どれか分からなければ候補を挙げて聞く'] : []),
    ...(toolNames.includes('execute_sql') ? ['- 社内 DB (商品・在庫・入荷など) は道具で読める: search_objects で表と列を探し、execute_sql で SELECT を流す (読むだけ)。社内 DB の話は投稿を検索せず、こちらを使う'] : []),
  ].join('\n');
}

export interface CheckResult {
  answer: string;
  /** true 合っている / false 違う / null 確かめの返事が読めなかった */
  ok: boolean | null;
  problem?: string;
  revised: boolean;
  seconds: number;
}

const CHECK_READ_CHARS = 800;
const CHECK_READ_TOTAL = 6_000;

/**
 * ★ 12-18: 答えを依頼の条件と突き合わせ、違えば 1 回だけ書き直す (段取りの ④ 確かめを手元のモデルで、道具なし)。
 * 書き添え (dateNote) は日付しか見られない。qwen3.5:9b は朝礼の動画を「夕礼の動画」として議事録にした (行事の名前のすり替え)。
 * 名前の種類を一覧にせず (会社の語を持ち込まない)、「依頼の条件と、読んだ物の条件」をモデルに比べさせる
 */
export async function checkAnswer(o: { request: string; answer: string; messages: ChatMessage[]; port: ModelPort; timeoutMs?: number }): Promise<CheckResult> {
  const t0 = Date.now();
  const ask = (askOrAll(o.request) || o.request).slice(-2_000);   // ★ 12-19: 何行もの依頼も全部 (長すぎる物は後ろ 2,000 字)
  let read = '';
  for (const m of o.messages) {
    if (m.role !== 'tool' || read.length >= CHECK_READ_TOTAL) continue;
    read += `\n--- ${m.tool_name ?? '道具'}\n${m.content.slice(0, CHECK_READ_CHARS)}`;
  }
  const prompt = [
    '次の「依頼」と「答え」を、答えを作るときに「読んだ物」と比べてください。',
    '見るのは 1 点だけ: 依頼に書かれた条件 (日付・行事や会議の名前・人の名前・物の名前) と、読んだ物の条件が違うのに、答えが違うと言わずに依頼どおりの物として書いていないか。',
    '違う物を「依頼の物は無いが、近い物ならある」と断って示しているなら合っている。',
    '返事は JSON を 1 つだけ: {"ok": true} か {"ok": false, "problem": "何が違うかを 1 文で"}',
    '',
    `依頼: ${ask.replace(/^ユーザーの質問:\s*/, '')}`,
    '',
    `答え:\n${o.answer}`,
    '',
    `読んだ物:${read || '\n(道具を使っていない)'}`,
  ].join('\n');
  const timeoutMs = o.timeoutMs ?? 60_000;
  const r = await o.port.chat([{ role: 'user', content: prompt }], [], timeoutMs);
  const verdict = parseVerdict(r.message.content);
  if (verdict?.ok !== false) return { answer: o.answer, ok: verdict ? true : null, revised: false, seconds: (Date.now() - t0) / 1000 };
  const problem = verdict.problem || '依頼の条件と読んだ物が違う';
  const again = await o.port.chat(
    [...o.messages, { role: 'user', content: `確かめた結果、直してほしい所があります: ${problem}\n道具は使わずに、答えを書き直してください。依頼の物と違う物は「依頼の物は見つからない。近い物ならこれがある」と、違うことをはっきり書くこと。` }],
    [],
    timeoutMs,
  );
  const fixed = again.message.content.trim();
  return { answer: fixed || o.answer, ok: false, problem, revised: Boolean(fixed), seconds: (Date.now() - t0) / 1000 };
}

function parseVerdict(s: string): { ok: boolean; problem?: string } | null {
  const m = /\{[^{}]*"ok"[^{}]*\}/.exec(s);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]) as { ok?: unknown; problem?: unknown };
    return typeof j.ok === 'boolean' ? { ok: j.ok, ...(typeof j.problem === 'string' ? { problem: j.problem } : {}) } : null;
  } catch {
    return null;
  }
}

const TYPE_NAMES: Record<string, string> = { video: '動画', image: '画像', audio: '音声', voice: '音声', file: 'ファイル', document: 'ファイル' };
const INVENTORY_HEAD = 40;
const INVENTORY_MAX = 30;

/**
 * ★ 12-18: 部屋の目録 (添付のある投稿の日付・種類・ID・頭の文)。get_messages の結果から作る。
 * 手元のモデルは「どこを見ればよいか」を知らない (近い日の物を示せない・夕礼が無いとき朝礼の動画を示せない)。
 * 探させるより、ハーネスが先に「この部屋に何があるか」を渡す
 */
export function roomInventory(raw: string): string[] {
  let msgs: Array<Record<string, unknown>>;
  try {
    const j = JSON.parse(raw) as { messages?: unknown };
    msgs = Array.isArray(j.messages) ? (j.messages as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const m of msgs) {
    const type = String(m.type ?? 'text');
    if (type === 'text' || type === 'system') continue;
    const when = /^\d{4}-(\d{2}-\d{2} \d{2}:\d{2})/.exec(String(m.created_at_local ?? ''))?.[1] ?? '?';
    const body = typeof m.content === 'string' ? m.content.replace(/\s+/g, ' ').trim() : '';
    const head = body ? (body.length > INVENTORY_HEAD ? `${body.slice(0, INVENTORY_HEAD)}…` : body) : '(文なし)';
    out.push(`- [${when} ${TYPE_NAMES[type] ?? type} id=${String(m.id)}] ${head}`);
    if (out.length >= INVENTORY_MAX) break;
  }
  return out;
}

const DB_INVENTORY_MAX = 20;
const DB_COLUMNS_MAX = 60;

function resultNames(raw: string): Array<{ name: string; schema?: string }> {
  try {
    const j = JSON.parse(raw) as { data?: { results?: Array<{ name?: unknown; schema?: unknown }> } };
    return (j.data?.results ?? []).filter((r) => typeof r.name === 'string').map((r) => ({ name: r.name as string, ...(typeof r.schema === 'string' ? { schema: r.schema } : {}) }));
  } catch {
    return [];
  }
}

/**
 * ★ 12-18: 社内 DB の表と列の一覧 (search_objects で集める)。手元のモデルは表を見当で選び、列の名前を間違える
 * (在庫を聞かれて出品の表を引く・「商品コード」という列は無い)。部屋の目録と同じく、探させずに先に渡す。
 * どの DB でも同じ作り (表・列の名前は道具が返したものだけ。会社の語を書かない)
 */
type ToolCall = (name: string, args: Record<string, unknown>) => Promise<string>;
export interface DbObject { schema: string; name: string; kind: string; cols: string[] }

export async function dbObjects(call: ToolCall): Promise<DbObject[]> {
  const safe = (n: string, a: Record<string, unknown>) => call(n, a).catch(() => '');
  const objects = [
    ...resultNames(await safe('search_objects', { object_type: 'table', detail_level: 'names', limit: DB_INVENTORY_MAX })).map((o) => ({ ...o, kind: '表' })),
    ...resultNames(await safe('search_objects', { object_type: 'view', detail_level: 'names', limit: DB_INVENTORY_MAX })).map((o) => ({ ...o, kind: 'ビュー' })),
  ].slice(0, DB_INVENTORY_MAX);
  const out: DbObject[] = [];
  for (const o of objects) {
    if (!o.schema) continue;
    const cols = resultNames(await safe('search_objects', { object_type: 'column', schema: o.schema, table: o.name, detail_level: 'names', limit: DB_COLUMNS_MAX })).map((c) => c.name);
    out.push({ schema: o.schema, name: o.name, kind: o.kind, cols });
  }
  return out;
}

export function formatDbObjects(objects: DbObject[]): string[] {
  return objects.map((o) => `- ${o.schema}.${o.name} (${o.kind}): ${o.cols.join(', ')}`);
}

export async function dbInventory(call: ToolCall): Promise<string[]> {
  return formatDbObjects(await dbObjects(call));
}

const quoteIdent = (s: string) => `\`${s.replace(/`/g, '``')}\``;

/**
 * ★ 12-18: 依頼の言葉が、DB のどの表・列の値に何件あるかを数える (表と列の一覧を渡しても、qwen3.5:9b は
 * 「シバウラの管理機の入荷日」で値の無い売約の表を引いた。535 件あるのは商品の表)。
 * 言葉は依頼の漢字・カタカナだけ (requestedWords) なので SQL に入れても引用符は入らないが、念のため ' と \ を外す。読むだけ (SELECT)
 */
export async function dbWordPlaces(call: ToolCall, objects: DbObject[], words: string[]): Promise<string[]> {
  if (!words.length) return [];
  const found = new Map<string, string[]>(words.map((w) => [w, []]));
  for (const w of words) {
    const lit = w.replace(/['\\%_]/g, '');
    for (const o of objects) {
      if (!o.cols.length) continue;
      const sums = o.cols.map((c, i) => `SUM(CAST(${quoteIdent(c)} AS CHAR) LIKE '%${lit}%') AS c${i}`).join(', ');
      const raw = await call('execute_sql', { sql: `SELECT ${sums} FROM ${quoteIdent(o.schema)}.${quoteIdent(o.name)}` }).catch(() => '');
      let row: Record<string, unknown> | undefined;
      try {
        // ★ 12-18: 橋が execute_sql の結果の頭に「(ハーネスから: 結果は N 行…)」を足すので、その行を外してから読む
        //   (外さずに読んでいた間 (q9・q10) は、言葉の場所が黙って 1 つも渡っていなかった)
        row = (JSON.parse(raw.replace(/^\(ハーネスから:[^\n]*\n/, '')) as { data?: { statements?: Array<{ rows?: Array<Record<string, unknown>> }> } }).data?.statements?.[0]?.rows?.[0];
      } catch {
        continue;
      }
      if (!row) continue;
      o.cols.forEach((c, i) => {
        const n = Number(row![`c${i}`] ?? 0);
        if (n > 0) found.get(w)!.push(`${o.schema}.${o.name}.${c} (${n} 件)`);
      });
    }
  }
  return words.map((w) => (found.get(w)!.length ? `- 「${w}」: ${found.get(w)!.join(', ')}` : `- 「${w}」: どの表の値にも出てこない`));
}

export interface LocalRunResult { answer: string | null; /** ★ 12-18 ハーネスが依頼に足したもの */ added?: string[]; loop: LoopResult; model: string; refused: string[]; /** モデルに見せた道具の名前 */ shown?: string[]; /** ★ 12-18 確かめ (check: true のとき) */ check?: CheckResult; /** ★ 12-19 シェルの箱で出来たファイル (runLocalReal が取り出す) */ files?: OutputFile[]; skippedFiles?: string[]; /** ★ 12-20 スキル (docs/18 §4.10): 使った物 (名前・sha256・更新時刻・当たった言葉)・予算で落とした物・使えない物。本文は入れない */ skills?: { used: import('./skills.mts').SkillRecord[]; dropped: string[]; broken: import('./skills.mts').BrokenSkill[] }; /** ★ 12-20 測りの形の印: 道具の説明の 2 文を外した */ specHints?: false; /** ★ 12-23 目を付けた便か (docs/18 §6.11) */ vision?: boolean; /** ★ 12-23 見えない画像があったので画像のモデルでやり直した */ imageRedo?: true }

export async function runLocalAnswer(o: {
  request: string;
  port: ModelPort;
  openBridge: () => Promise<Bridge>;
  now?: () => number;
  date?: Date;
  /** ★ 12-18 A: 前置きの後ろに足す知識 (社内 DB の話のときの organon の SQL の手引き。v2 と同じ条件で本体側が決める) */
  knowledge?: string;
  /** ★ 12-18: 答えを依頼の条件と突き合わせ、違えば書き直す (checkAnswer) */
  check?: boolean;
  /** ★ 12-18: 依頼の言葉が出てこない投稿だと知らせる (wordNote) */
  wordNote?: boolean;
  /** ★ 12-20 スキル (docs/18 §4.10): ハーネスが選んだやり方。依頼の後ろに足す */
  skills?: { block: string; names: string[] };
  /** ★ 12-20 段階 1 の測り: false なら道具の説明から PDF の字・式の文を外す */
  specHints?: boolean;
  /** ★ 12-18: 部屋の目録を依頼の後ろに足す (roomInventory) */
  inventory?: boolean;
  /** ★ 12-19: 目がある (画像を見せる)。指示を替え、画像の依頼では get_message_media を促す */
  vision?: boolean;
  /** ★ 12-18: 社内 DB の表と列の一覧を依頼の後ろに足す (dbInventory) */
  dbInventory?: boolean;
  /** ★ 12-18: 計算の道具 (calculate) を足す */
  calculator?: boolean;
  /** ★ 12-19: 依頼に出てくる部屋の名前に room_id を書き添える (mentionedRooms) */
  roomNames?: boolean;
  /** ★ 12-19: シェルの箱 (run_python) を ③ に渡す。依頼の置き場は呼ぶ側が作って消す (runLocalReal) */
  /** ★ 12-20 対話の CLI: 道具を呼ぶ前に知らせる */
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  /** ★ 12-21 対話の CLI の /debug: ループの途中の知らせ (依頼に足した物も harness で知らせる) */
  onEvent?: (e: LoopEvent) => void;
  shell?: { ws: Workspace; log?: (e: ShellLogEntry) => void; state?: ShellState; /** ★ 12-20 案 A: 部屋の添付を /work に置く道具 (頼んだ人の鍵の中継の URL) */ keyUrl?: string; /** ★ 12-30 止めるボタンの合図 (台本の箱を名前で止める) */ signal?: AbortSignal };
  /** ★ 12-30 止めるボタンの合図 (docs/18 §4.7)。ループとモデルの口に渡す。立ったら LhCancelledError */
  signal?: AbortSignal;
}): Promise<LocalRunResult> {
  // ★ 12-18: 計算の道具を足す (calc.mts。橋の外、手元で計算する)
  const opened = await o.openBridge();
  const withCalc = o.calculator ? withCalculator(opened) : opened;
  const withBox = o.shell ? withShell(withCalc, { ...o.shell, ...(o.specHints === false ? { specHints: false } : {}), wanted: wantedKinds(askOrAll(o.request)), wantFormula: wantsFormula(askOrAll(o.request)) }) : withCalc;
  const boxRoom = /現在のルーム ID: (\S+)/.exec(o.request)?.[1];
  const bridge = o.shell?.keyUrl && boxRoom ? withRoomFiles(withBox, { keyUrl: o.shell.keyUrl, roomId: boxRoom, ws: o.shell.ws, replyTo: replyTargetId(o.request) }) : withBox;
  try {
    let request = stripRequestId(o.request);
    const added: string[] = [];   // ★ 12-18: ハーネスが依頼に足したもの (記録に残す。足したつもりで黙って落ちていたのを見つけるため)
    const roomId = /現在のルーム ID: (\S+)/.exec(o.request)?.[1];
    if (o.inventory && roomId) {
      const lines = roomInventory(await bridge.call('get_messages', { room_id: roomId, limit: 100 }).catch(() => ''));
      added.push(`部屋の目録 ${lines.length} 行`);
      if (lines.length) request += `\n\n## この部屋の添付のある投稿の目録 (ハーネスが集めた。新しい順・直近 100 件から)\n以下は資料です。依頼の物がここに無ければ「無い」と言い、近い物があれば示すこと\n${lines.join('\n')}`;
    }
    if (o.roomNames && bridge.specs.some((t) => t.function.name === 'list_rooms')) {
      const rooms = mentionedRooms(await bridge.call('list_rooms', {}).catch(() => ''), o.request, roomId);
      added.push(...rooms.map((r) => `部屋の名前 ${r.name}`));
      request += roomNamesNote(rooms);
    }
    // ★ 12-18: 社内 DB の道具を見せるときは、表と列の一覧も先に渡す (dbInventory)
    if (o.dbInventory && bridge.specs.some((t) => t.function.name === 'search_objects')) {
      const call: ToolCall = (n, a) => bridge.call(n, a);
      const objects = await dbObjects(call);
      const lines = formatDbObjects(objects);
      added.push(`DB の表 ${lines.length} 行`);
      if (lines.length) request += `\n\n## 社内 DB の表と列の一覧 (ハーネスが集めた)\n以下は資料です。execute_sql はここにある表と列の名前で書くこと。依頼の物を探す表が無ければ「無い」と言うこと\n${lines.join('\n')}`;
      // ★ 12-18: 依頼の言葉がどの表・列の値にあるか (dbWordPlaces)
      const places = await dbWordPlaces(call, objects, requestedWords(o.request).filter((w) => !DB_ASK_WORDS.has(w)));
      added.push(...places.map((p) => `言葉の場所 ${p}`));
      if (places.length) request += `\n\n## 依頼の言葉が DB のどこにあるか (ハーネスが数えた。値に含む件数)\n件数のある表・列から引くこと。どこにも無い言葉は、その名前の列や値が無いということ\n${places.join('\n')}`;
    }
    // ★ 12-20 スキル: 依頼の後ろに足す (③ は instructionsAfterRequest の形。小さいモデルは後ろの方が効いた、12-18)
    if (o.skills?.block) {
      request += o.skills.block;
      added.push(...o.skills.names.map((n) => `スキル ${n}`));
    }
    const track: WordTrack = { missing: new Set(), found: new Set() };   // ★ 12-21 wordNote が読んだ投稿ごとに見た言葉
    const emit = (e: LoopEvent) => { try { o.onEvent?.(e); } catch { /* 知らせが落ちても進める */ } };
    for (const a of added) emit({ kind: 'harness', step: 0, note: `依頼に足した: ${a}` });
    const loop = await runLocalLoop({
      system: localSystemPrompt(o.date ?? new Date(), bridge.specs.map((t) => t.function.name), { vision: o.vision }) + (o.knowledge ?? ''),
      requiredTools: [imageRequirement(o.request, o.vision === true, !!o.shell), calcRequirement(o.request, o.calculator === true, !!o.shell)].filter((t): t is { name: string; nudge: string; keepIfIgnored?: boolean } => !!t),
      request,
      port: o.port,
      tools: bridge,
      now: o.now ?? (() => Date.now()),
      maxToolChars: 4_000,
      nudge: LOCAL_NUDGE,
      maxNudges: 2,   // 12-18 fable B: 8 手 × 約 2,400 トークン + 前置きで 32k に収まる見積もり
      instructionsAfterRequest: true,
      ...(o.onToolCall ? { onToolCall: o.onToolCall } : {}),
      ...(o.onEvent ? { onEvent: o.onEvent } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      // ★ 12-18: 依頼と違う日の投稿だと知らせる (dateNote)。依頼の言葉が出てこない投稿だと知らせる (wordNote、LH_LOCAL_WORDNOTE=1 の試し)
      annotate: ((d, w) => (n: string, a: Record<string, unknown>, out: string) => (w ? w(n, a, d(n, a, out)) : d(n, a, out)))(dateNote(o.request), o.wordNote ? wordNote(o.request, track) : null),
      // ★ 12-21: 読んだ投稿のどれにも出てこなかった言葉を、答えが断らずに使っていたら 1 回だけ書き直させる (wordNote と同じ旗)
      ...(o.wordNote ? {
        answerNudge: (a: string) => {
          const fix = wordFixNudge(neverFound(track), a);
          if (fix) added.push(`言葉の書き直し ${fix.words.join(',')}`);
          return fix;
        },
      } : {}),
    });
    const base = { added, loop, model: o.port.model, refused: [...bridge.refused], shown: bridge.specs.map((t) => t.function.name) };
    if (!o.check || !loop.answer || !loop.messages || o.signal?.aborted) return { answer: loop.answer, ...base };
    try {
      const check = await checkAnswer({ request: o.request, answer: loop.answer, messages: loop.messages, port: o.port });
      return { answer: check.answer, check, ...base };
    } catch {
      return { answer: loop.answer, ...base };   // 確かめが落ちても答えは返す
    }
  } finally {
    await bridge.close();
  }
}
