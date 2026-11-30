/**
 * #405 Realtime 音声会話モード — ブラウザと OpenAI を繋ぐための 3 つの口 (docs/08 §12)。
 *
 * ★ 音声はここを通らない。ブラウザ ↔ OpenAI の直通で、サーバに 1 バイトも来ない。
 *   ここがやるのは (1) 使い捨てトークンの発行 (2) 道具の実行 (3) 計測の受け取り の 3 つだけ。
 *
 * ★ なぜ agent-server に置くか (docs/08 §12):
 *   - `OPENAI_API_KEY` がここにある / `authenticate` が本体と JWT_SECRET を共有している
 *   - ★ **ルームごとの MCP を解決する仕組み (roomMcpManager) がここにしかない**
 *   別の場所に作ると同じものをもう一度書くことになる。
 *
 * ★★ 既定経路 (Light v2) には in-process の MCP が存在しない (v2 は codex CLI に設定を渡すだけ)。
 *   したがってここは **`getOrCreateRoomMcp` を自分で呼んで同じ 3 層を起こす**。
 *   「動いているものを流用する」のではない。冷間起動は遅いので **セッション発行時に済ませ、
 *   会話中には乗せない** (docs/08 §12.4-2)。
 *
 * ★★★★ 検証が二段ある理由 (docs/08 §12.4-4):
 *   WebRTC では道具を実行するのが**ブラウザ**。発行時に道具を絞っても、壊れた/悪意ある
 *   クライアントは道具の口へ任意の名前を直接投げられる。こちらは OpenAI と繋がっていないので
 *   `call_id` の真正性も確かめられない。→ **台帳を持ち、実行時にも 3 点を検証する。**
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import * as config from '../config.mts';
import { logger } from '../lib/logger.mts';
import { getOrCreateRoomMcp, awaitTealusRetry } from '../mcp/roomMcpManager.mts';
import { getBotIdentity } from '../webhook/handler.mts';
// ★ #437 Light と同じ 2 つを、会話モードにも載せる (どちらも env で opt-in)
import { loadOrganonPolysemeForPrompt } from '../lib/organonContext.mts';
import { loadVocabForPrompt } from '../lib/vocabContext.mts';
import { partsFor } from '../lib/promptKnowledge.mts';
import { loadMemoryForPrompt } from '../memory/fileMemory.mts';
import { resolveRoomArg } from '../lib/voiceChatRoomArg.mts';
import { capToolOutput } from '../lib/voiceChatToolOutput.mts';
import { requesterRoomIds, scopeToolArgs, filterListRooms, describeToolForVoice } from '../lib/voiceChatRequesterScope.mts';
import { pool } from '../context/sessionManager.mts';
import { readRoomConfig } from '../lib/roomConfigPaths.mts';
import { todayLine } from '../lib/todayLine.mts';

export const router = express.Router();

/**
 * ★ 会話モードに出す道具の決まり方 (#418、docs/08 §12.17)。
 *
 * ★★ 2026-09-06 に **許可リストから「既定で全許可 + 外す」へ転回した**。利用者提案:
 *   「許可リストは案外ユーザに負荷がかかる。既定はすべて許可して、ドロップダウンで外す方が
 *    認知負荷が低い。SQL の書き込みは運用の問題で、読み込みだけに抑えるなら DB 側で
 *    VIEW だけ解放すればよく、MCP の問題ではない」
 *
 * ★ 許可リストが立っていた根拠は 2 つあったが、**1 つは実測で消えた**:
 *   ~~道具が増えると遅くなる~~ → 6→9 で中央値 1.05s → 1.02s (2026-09-05、docs/08 §12.11)
 *   破壊的な道具の誤爆を防ぐ  → ★ これだけが残り、DEFAULT_DENY になった
 *
 * ★★ 実際に困っていたこと: 管理者が道具の名前を知る手段が起動ログしかなく、
 *   1 ルームあたり **30 個が落ちていた** (有用な tavily 検索・社内DB 検索を含む)。
 */
const DEFAULT_DENY = new Set([
  'delete_room',
  'create_room',
  'write_file',
  'edit_file',
  'move_file',
  // ★ 2026-10-16 tealus-mcp v0.16.0 で黙って増えた。'member' の部屋では声の聞き違いで他人の本文を書き換えられる
  'edit_message',
]);

/**
 * ★★ 外せない道具。**`/promote` (昇格) が `serverOf` 経由で使う**ので、
 *   ここが消えると「このルームに残す」が 409 になる (docs/08 §1.2.2 の成立条件が壊れる)。
 * ★ モデルへの宣言から外れることはあってよいが、**実行できる集合からは外さない**。
 */
const PROTECTED_TOOLS = new Set(['send_message']);

/**
 * ★ 1 つの道具を出すか決める。
 *
 * ```
 * PROTECTED       → 許可 (denied に書かれていても無視)
 * denied に在る    → 拒否
 * DEFAULT_DENY    → restored に在れば許可、無ければ拒否
 * それ以外         → 許可
 * ```
 * ★ denied と restored の両方に在るときは **denied が勝つ** (安全側に倒す)。
 */
function isToolAllowed(name: string, restored: Set<string>, denied: Set<string>): boolean {
  if (PROTECTED_TOOLS.has(name)) return true;
  if (denied.has(name)) return false;
  if (DEFAULT_DENY.has(name)) return restored.has(name);
  return true;
}

/**
 * ★ そのルームの設定。**DB の列から来る** (`rooms.voice_conversation_*`)。
 *
 * ★★ `room_settings.json` には置かない。`PUT /config/room/:roomId/settings` は認証のみで
 *   メンバー確認も管理者確認も無く、**誰でも任意のルームの道具の門を開けてしまう**。
 *   会話モードを開く判定と同じ場所・同じ門 (`PUT /api/rooms/:id` = requireRoomAdmin) に置く。
 *
 * ★★★ `voice_conversation_tools` は 028 では「足す道具」だったが、#418 で
 *   **「既定で外れている道具を戻す」に読み替えた**。新方式ではどちらも同じ『明示許可』なので、
 *   既存データ (社内DB検索の execute_sql 等) は**既定で許可される = no-op** になる。
 *   ★ 意味を反転させて使い回すと、その実データが「外す」に化けるので、外す方は新しい列にした。
 */
function nameSetOf(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set();   // ★ 壊れた値は無視する (勝手に開けも閉めもしない)
  return new Set(raw.filter((x): x is string => typeof x === 'string' && !!x.trim()));
}

/** 既定で外れているものを、このルームでは戻す */
function restoredToolsOf(room: Record<string, unknown>): Set<string> {
  return nameSetOf(room.voice_conversation_tools);
}

/** このルームでは外す */
function deniedToolsOf(room: Record<string, unknown>): Set<string> {
  return nameSetOf(room.voice_conversation_denied_tools);
}

/**
 * ★ 由来の印 (docs/08 §12.10)。**ルームには普段の AI 応答も出るので、区別が付かないと
 *   後から見た人が追えない。** 昇格 (人がボタン) と 道具経由 (AI が自分で送る) の
 *   **両方に付ける** (#417)。
 *
 * ★★ 「AI が書けること」自体は直さない (利用者判断 2026-09-06:「むしろ好ましい。
 *   ユーザが送ることを承諾している」)。★★★ **承諾で解決しないのが印の方**である ——
 *   承諾したのは送る人で、**後から読む人は知らない**。印は読む人のためのもの。
 */
const ORIGIN_MARK = '🎙 会話モードから';

/** 本文の先頭に印を付ける。★ 既に付いていれば足さない (モデルが真似して書くことがある) */
function withOriginMark(content: string): string {
  return content.startsWith(ORIGIN_MARK) ? content : `${ORIGIN_MARK}

${content}`;
}

/** MCP の道具 1 つ。inputSchema は JSON Schema そのものなので、そのまま parameters にできる */
interface McpToolLike {
  name: string;
  description?: string;
  inputSchema?: unknown;
}
interface McpServerLike {
  name?: string;
  listTools: () => Promise<McpToolLike[]>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

interface SessionEntry {
  userId: string;
  roomId: string;
  /** #477 正直な返事に添える、いまの部屋の名前 */
  roomName: string;
  allowedTools: Set<string>;
  serverOf: Map<string, McpServerLike>;
  issuedAt: number;
  /** #477 アシスタントが参加しているルームの ID。undefined = まだ引いていない / null = 引けなかった */
  knownRoomIds?: Set<string> | null;
}

/** セッション台帳。TTL を過ぎたものは掃除する (プロセス内。再起動で消えてよい) */
const sessions = new Map<string, SessionEntry>();
const SESSION_TTL_MS = 30 * 60 * 1000;

function sweep(): void {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.issuedAt > SESSION_TTL_MS) sessions.delete(id);
  }
}

/** テスト用。台帳を空にする */
export function _resetForTest(): void {
  sessions.clear();
}

/** JWT のペイロードから呼び出し元の user id を取る */
/** session_id の形 (発行は randomUUID())。ファイル名に使うので、これ以外は受け取らない (#459) */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function callerId(req: Request): string | null {
  const u = (req as Request & { user?: { id?: string } }).user;
  return u && typeof u.id === 'string' ? u.id : null;
}

/**
 * 呼び出し元のトークンで本体の `GET /api/rooms/:id` を引く。
 * ★ これ 1 回で **参加しているか (requireMember が 403 を返す) と、開けてよいルームか (列)** の
 *   両方が分かる。認可を本体に委ねるのは ccQueue の前例と同じ (agent-server は DB を引かない)。
 */
/** 本体に部屋を聞けなかったとき (5xx・形の違う応答) の文 */
const UPSTREAM_DOWN = '本体につながりませんでした。少し待ってやり直してください';

async function resolveRoom(req: Request, roomId: string): Promise<{ ok: true; room: Record<string, unknown> } | { ok: false; status: number }> {
  const auth = req.headers.authorization as string;
  const res = await fetch(`${config.TEALUS_API_URL}/api/rooms/${roomId}`, {
    headers: { Authorization: auth },
  } as RequestInit);

  if (res.status === 401) return { ok: false, status: 401 };
  if (res.status === 403 || res.status === 404) return { ok: false, status: 403 };
  if (!res.ok) return { ok: false, status: 502 };

  const body = await res.json() as { room?: Record<string, unknown> };
  if (!body.room) return { ok: false, status: 502 };
  return { ok: true, room: body.room };
}

/** MCP の道具 → Realtime の関数宣言。inputSchema は JSON Schema なので変換は名前の付け替えだけ */
function toFunctionTools(tools: McpToolLike[]): Array<Record<string, unknown>> {
  // ★ 説明は会話モードでの振る舞いに合わせて差し替える (改善ループ 38。search_messages の「省略時 cross-room」)
  return tools.map(describeToolForVoice).map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description || '',
    parameters: t.inputSchema || { type: 'object', properties: {} },
  }));
}

/**
 * ★ instructions の中身。**「最小にする」から「Light と同じ知識を載せる」へ 2 段で変わった。**
 *
 * ```
 * 2026-09-05 当初  ★ 最小。辞書も light_prompt.md も入れない
 *                  根拠: 既存経路が毎ターン約 96,000 tokens = 遅さの正体 (docs/08 §2.4)
 * 2026-09-05 訂正  ★★ light_prompt.md を戻した —— 「十把一絡げだった」。
 *                  大きいのは辞書 (57KB) だけで light_prompt は 8.8KB
 * 2026-09-13 #437  ★★★ organon と業務語彙も載せた (利用者の判断)
 * ```
 * ★★★★ #437 の根拠 (どちらも実測):
 * ```
 * ★ 大きさ   organon 21.8KB / 業務語彙 13.8KB —— ★★ 辞書は 57KB ではなかった
 *            (prompt に載るのは alias を持つ語だけ = 214 行)
 * ★★ 速さ    2026-09-13 の実測で 53 回・中央値 2,022ms・2 秒以内 49% = ★ 基準① は既に未達
 *            → **外しても速さは買えていない**
 * ★★★ 精度  利用者の指摘「ルームの会話精度と会話モードの精度が違いすぎる」。
 *            ★ Light は organon + 辞書を受け取り、会話モードだけ受け取っていなかった
 * ```
 * ★ 過去のやりとりは、いまも「毎回読ませる」のではなく「必要なときに道具で引く」。
 * ★★ `default_system_prompt.md` は**入れないまま** (毎ターン道具の往復が挟まり、基準① と衝突する)。
 */
export interface InstructionDeps {
  organon: () => string;
  vocab: () => string;
  /** ★ #439 (2026-09-27): ルームのメモリ。Light と同じ関数を、ルームの作業場所で読む */
  memory: (workspacePath: string) => string;
}

/** ★ #437 既定は本番と同じ経路 (Light と同じものを読む) */
const DEFAULT_INSTRUCTION_DEPS: InstructionDeps = {
  organon: () => loadOrganonPolysemeForPrompt(),
  vocab: () => loadVocabForPrompt(),
  memory: (workspacePath) => loadMemoryForPrompt(workspacePath),
};

export function buildInstructions(
  roomName: string,
  workspacePath: string,
  deps: InstructionDeps = DEFAULT_INSTRUCTION_DEPS,
): string {
  const base = [
    `あなたは社内メッセンジャー Tealus の「${roomName}」ルームで、音声で会話するアシスタントです。`,
    '過去のやりとりは道具 (get_messages / search_messages) で引けます。必要になったときだけ引いてください。',
    // #477 36 文字の ID を写させない (2 つの部屋の ID をつないで「権限がない」と答えた実例がある)
    'このルームのことを引くときは、room_id に "current" を渡してください (ID を調べて写す必要はありません)。',
    '★ 道具を呼ぶ前に「確認しますね」のように一言だけ挟んでください (黙って待たせない)。',
    '話し言葉で、短く答えてください。聞かれていないことを足さないこと。',
    '役職や呼び方はそのまま残してください。人物のフルネームに言い換えないこと。',
  ].join('\n');

  // ★ ルーム固有の指示は載せる (2026-09-05)。**そのルームの知識そのもの**で、会話モードが
  //   一番欲しいもの。社内DB ルームなら「6 つのビューの一覧」と「用語 → テーブルの対応表」が
  //   書いてあり、渡さないと AI が search_objects で調べ直して権限エラーを踏む。
  // ★★ 当初は「毎ターン 96,000 tokens が遅さの正体」(§2.4) を根拠に外していたが、
  //   **十把一絡げだった** —— 大きいのは辞書 (57KB) だけで light_prompt は 8.8KB。
  //   しかも instructions はセッション内で安定した接頭辞なのでキャッシュが効く。
  // ★★★ `default_system_prompt.md` は入れない。**サイズではなく中身の理由**:
  //   「応答前に必ず get_messages で直近を確認」「latency より質を優先」と書いてあり、
  //   毎ターン道具の往復が挟まる = 基準① (2 秒) と正面から衝突する。
  const parts = [base];

  // ★ #439 Step 3: 何を載せるかは宣言表 (promptKnowledge) に聞く。
  //   並べ方はここに残す —— 会話モードの instructions は **セッションの安定接頭辞**で、
  //   途中で変わると Realtime のセッションが崩れる。連結まで共通化してはいけない。
  const use = partsFor('conversation');

  try {
    // ★ G-1 置き場は workspace の外 `_room-configs` (AI が書ける場所から指示を読まない)
    if (use.includes('roomPrompt')) {
      const text = (readRoomConfig(workspacePath, 'light_prompt.md') ?? '').trim();
      if (text) parts.push(`## このルームの決まり\n\n${text}`);
    }
  } catch (err) {
    // 読めなくても会話は始める (指示が薄くなるだけ)
    logger.warn(`[voice-chat] light_prompt.md を読めませんでした: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ★★ #439 最後のズレ (2026-09-27 利用者判断「今入れる」)。9/14 に「単に忘れていた。入れたほうがよい」。
  //   止めていたのは「#437 の速さを n>50 で測り直してから」という順番だけだったが、会話モードは 9/18 以降
  //   使われず、前後の生ログも 7 日の保持で消えた = 測り直しは成り立たなくなった。
  //   ★ 入れた後に使われたら、速さを台帳の基準線 (53 往復・中央値 2,022ms) と比べる。遅くなっていたら戻す。
  if (use.includes('memory')) {
    try {
      const block = deps.memory(workspacePath).trim();
      if (block) parts.push(block);
    } catch (err) {
      logger.warn(`[voice-chat] メモリを読めませんでした: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ★★★★ #437 organon と業務語彙を載せる (2026-09-13、利用者の判断)。
  //
  // ★ 発端: 「ルームの会話精度と会話モードの精度があまりにも違いすぎる」。
  //   実物を読むと **会話モードだけが organon も辞書も受け取っていなかった** ——
  //   Light v1/v2 は自分で、Deep は dispatcher が呼んでおり、ここだけ別ルートだった。
  //
  // ★★ 外していた根拠 (§2.4「毎ターン約 96,000 tokens が遅さの正体」) は、実測で当てはまらない:
  //   organon 21.8KB / 業務語彙 13.8KB (★ 57KB ではない。alias を持つ語だけ) / light_prompt 8.8KB。
  //   ★★★ そして速さの基準はすでに未達 (2026-09-13: 53 回・中央値 2,022ms・2 秒以内 49%)。
  //   **外しても速さは買えていない。**
  //
  // ★ どちらも env で opt-in (ORGANON_INJECT / VOCAB_INJECT)。OFF なら空文字が返るので何も足さない。
  // ★★ 落ちても会話は始める —— 知識が薄くなるだけで、止める理由にはしない。
  for (const [name, part, load] of [
    ['organon', 'organon', deps.organon],
    ['業務語彙', 'vocab', deps.vocab],
  ] as const) {
    if (!use.includes(part)) continue;
    try {
      const block = load().trim();
      if (block) parts.push(block);
    } catch (err) {
      logger.warn(`[voice-chat] ${name} を読めませんでした: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ★ 改善ループ 143: 今日の日付 (Light v2 は 141 から)。会話モードは日付を知らず、「今月」「明日まで」を見当の年月で組んでいた。
  // ★ 144: 時刻は落として日付と曜日だけ・末尾に置く。instructions は始めたときの 1 回きりなので、時刻は会話の途中で古くなる
  //   (「今何時?」に始めた時刻で答えうる)。先頭近くに置くと分が変わるたびに後ろの辞書まで別物になり、接頭辞が揃わない
  parts.push(todayLine().replace(/ \d{2}:\d{2} \(日本時間\)/, ' (日本時間)'));
  return parts.join('\n\n');
}

/**
 * ★ 道具は同じ名前なら先に取った方が勝つ。部屋の設定の道具 (room-<id>-…) を後ろに回し、共通 (本体班が組み立てた tealus など) を優先する
 *   (改善ループ 15 回目)。並びが [部屋の分, 共通] のままだと、部屋の設定に別名で send_message を持つ道具を置けば横取りできた
 */
export function orderServersForToolPick<T extends { name?: string }>(servers: T[]): T[] {
  const isRoom = (s: T) => typeof s.name === 'string' && s.name.startsWith('room-');
  return [...servers.filter((s) => !isRoom(s)), ...servers.filter(isRoom)];
}

/**
 * POST /voice-chat/session — 会話を始める。
 * ★ ここが遅くてよい唯一の場所。MCP の冷間起動 (最悪 30 秒級) をここで吸収し、会話中に乗せない。
 */
router.post('/session', async (req, res) => {
  const userId = callerId(req);
  const roomId = typeof req.body?.room_id === 'string' ? req.body.room_id : '';
  if (!userId) return res.status(401).json({ error: '認証が必要です' });
  if (!roomId) return res.status(400).json({ error: 'room_id が必要です' });

  try {
    const resolved = await resolveRoom(req, roomId);
    if (!resolved.ok) {
      // ★ 本体の一時的な失敗 (502) は「使えない」と書かない (利用者が諦める)。改善ループ 26 回目
      return res.status(resolved.status).json({ error: resolved.status === 502 ? UPSTREAM_DOWN : 'このルームでは会話モードを使えません' });
    }
    // ★ 既定 false。開けていないルームは、参加していても開けない (docs/08 §4.1 の理由②)
    if (!resolved.room.voice_conversation_enabled) {
      return res.status(403).json({ error: 'このルームでは会話モードが有効になっていません' });
    }

    const agentId = getBotIdentity().user_id;
    if (!agentId) return res.status(503).json({ error: 'アシスタントが起動していません' });

    // MCP を温める + 道具一覧を取る。1 つのサーバが落ちても会話は始められるようにする
    const workspacePath = path.join(config.WORKSPACE_ROOT, agentId, roomId);
    // ★ 道具は会話の最初に決まるので、tealus を起こし直している最中なら待つ (改善ループ 35)
    // ★★ 接続の上限 (30 秒) まで待つ (改善ループ 37)。10 秒では足りない: tealus の接続は 10-23〜11-01 の起動 18 回のうち
    //   9 回が 17.9〜28.3 秒で、見切った会話は最後まで道具なしだった。画面の会話開始の待ちは 60 秒 (VOICE_CHAT_START_TIMEOUT_MS)。
    //   失敗が続いても起こし直しは 1 分に 1 回なので、毎回は待たない
    await awaitTealusRetry(30_000);
    const servers = await getOrCreateRoomMcp(agentId, roomId, workspacePath) as unknown as McpServerLike[];

    // ★ そのルームで許す道具 = 全部 − 既定で外す分 − ルームが外した分 + ルームが戻した分 (#418)
    const restored = restoredToolsOf(resolved.room);
    const denied = deniedToolsOf(resolved.room);
    const serverOf = new Map<string, McpServerLike>();
    const picked: McpToolLike[] = [];
    const dropped: string[] = [];
    for (const s of orderServersForToolPick(servers)) {
      let tools: McpToolLike[];
      try {
        tools = await s.listTools();
      } catch (err) {
        logger.warn(`[voice-chat] listTools 失敗 (この MCP は道具なしで続行): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const t of tools) {
        if (serverOf.has(t.name)) continue;
        if (!isToolAllowed(t.name, restored, denied)) { dropped.push(t.name); continue; }
        serverOf.set(t.name, s);
        // ★ 外せない道具は実行できる集合には残すが、モデルへの宣言からは
        //   ルームの指定どおり外す (昇格は動かしたまま、声からは呼ばせない)
        if (!denied.has(t.name)) picked.push(t);
      }
    }

    const roomName = typeof resolved.room.name === 'string' ? resolved.room.name : 'このルーム';
    // ★ #437 大きさを記録に残す。次に「遅い」と言うときの材料になる ——
    //   ★★ 2026-09-05 に「96,000 tokens が遅さの正体」と書いたときは、**何がどれだけ大きいかを
    //   測っていなかった** (実際は辞書 57KB の話で、light_prompt は 8.8KB だった)。黙って膨らませない。
    const instructions = buildInstructions(roomName, workspacePath);
    const sessionConfig = {
      session: {
        type: 'realtime',
        model: config.REALTIME_MODEL,
        instructions,
        tools: toFunctionTools(picked),
        tool_choice: 'auto',
        audio: {
          // ★ turn_detection: null = サーバ側の発話検知を切る = 押して話す (docs/08 §5.1)
          input: { turn_detection: null, transcription: { model: 'gpt-4o-mini-transcribe' } },
        },
      },
    };

    const secretRes = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.OPENAI_API_KEY}`,   // ★ ブラウザには絶対に出さない
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(sessionConfig),
    } as RequestInit);

    if (!secretRes.ok) {
      const detail = await secretRes.text().catch(() => '');
      logger.error(`[voice-chat] client_secrets が ${secretRes.status}: ${detail.slice(0, 300)}`);
      return res.status(502).json({ error: '音声セッションを開始できませんでした' });
    }
    const secret = await secretRes.json() as { value?: string };

    sweep();
    const sessionId = randomUUID();
    sessions.set(sessionId, {
      userId, roomId, roomName,
      allowedTools: new Set(serverOf.keys()),
      serverOf,
      issuedAt: Date.now(),
    });

    // ★ 外した道具の名前も出す。設定画面が無かった頃はこれが唯一の手段だった (#418 で画面が付く)
    logger.info(`[voice-chat] session ${sessionId.slice(0, 8)} room=${roomId} tools=${picked.length} `
      + `instructions=${Buffer.byteLength(instructions, 'utf8')}B by ${userId}`
      + (dropped.length ? ` (外した: ${dropped.join(', ')})` : ''));
    res.json({ session_id: sessionId, client_secret: secret.value, model: config.REALTIME_MODEL });
  } catch (err) {
    logger.error(`[voice-chat] session error: ${err instanceof Error ? err.message : String(err)}`);
    res.status(500).json({ error: '音声セッションの開始に失敗しました' });
  }
});

/**
 * GET /voice-chat/tools — そのルームで使える道具の一覧 (#418、docs/08 §12.17)。
 *
 * ★ 設定画面が「何を外せるか」を出すために要る。**これまで名前を知る手段は起動ログしか無かった。**
 *
 * ★★ MCP を起こすので数秒かかる (冷間は最悪 30 秒級)。`getOrCreateRoomMcp` はキャッシュ済みなので
 *   子プロセスは増えず、**副次効果として設定画面で温まり、直後の /session が速くなる**。
 *
 * ★ `default_denied` と `protected` も返すのは、**client に同じリストを二重持ちさせない**ため
 *   (2 か所に置くと、片方だけ直して食い違う)。
 */
router.get('/tools', async (req, res) => {
  const userId = callerId(req);
  const roomId = typeof req.query.room_id === 'string' ? req.query.room_id : '';
  if (!userId) return res.status(401).json({ error: '認証が必要です' });
  if (!roomId) return res.status(400).json({ error: 'room_id が必要です' });

  try {
    const resolved = await resolveRoom(req, roomId);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ error: resolved.status === 502 ? UPSTREAM_DOWN : 'このルームの道具は見られません' });
    }
    // ★ 開けていないルームのために MCP を温めない (/session と同じ判定)
    if (!resolved.room.voice_conversation_enabled) {
      return res.status(403).json({ error: 'このルームでは会話モードが有効になっていません' });
    }

    const agentId = getBotIdentity().user_id;
    if (!agentId) return res.status(503).json({ error: 'アシスタントが起動していません' });

    const workspacePath = path.join(config.WORKSPACE_ROOT, agentId, roomId);
    const servers = await getOrCreateRoomMcp(agentId, roomId, workspacePath) as unknown as McpServerLike[];

    const seen = new Set<string>();
    const tools: Array<{ name: string; description: string }> = [];
    for (const s of servers) {
      let list: McpToolLike[];
      try {
        list = await s.listTools();
      } catch (err) {
        // ★ 1 つ落ちても画面は出す (全部揃わないと設定できない、にしない)
        logger.warn(`[voice-chat] listTools 失敗 (この MCP は一覧から外す): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const t of list) {
        if (seen.has(t.name)) continue;   // ★ 先勝ち (/session の選別と同じ規則)
        seen.add(t.name);
        tools.push({ name: t.name, description: t.description || '' });
      }
    }

    res.json({
      tools,
      default_denied: [...DEFAULT_DENY],
      protected: [...PROTECTED_TOOLS],
    });
  } catch (err) {
    logger.error(`[voice-chat] tools error: ${err instanceof Error ? err.message : String(err)}`);
    res.status(500).json({ error: '道具の一覧を取得できませんでした' });
  }
});

/**
 * POST /voice-chat/tool-call — ブラウザが受け取った道具の要求を、こちらで実行する。
 * ★ 二段目の検証はここ。発行時に絞ってあることを信用しない (実行者がブラウザなので)。
 */
router.post('/tool-call', async (req, res) => {
  const userId = callerId(req);
  const { session_id: sessionId, name, arguments: rawArgs } = req.body || {};
  if (!userId) return res.status(401).json({ error: '認証が必要です' });

  const entry = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
  //  3 点とも落ちたら同じ 403 にする (どれで落ちたかを外に教えない)
  if (!entry || entry.userId !== userId || typeof name !== 'string' || !entry.allowedTools.has(name)) {
    logger.warn(`[voice-chat] 道具の要求を拒否: session=${String(sessionId).slice(0, 8)} name=${name} by ${userId}`);
    return res.status(403).json({ error: 'この道具は使えません' });
  }

  const started = Date.now();
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? JSON.parse(String(rawArgs)) : {};
  } catch {
    // 引数が壊れていてもモデルに返して直させる (会話を止めない)
    return res.json({ output: '引数の JSON が壊れています。組み立て直してください。', elapsed_ms: 0 });
  }

  // ★ AI が自分で送る投稿にも 由来の印を付ける (#417)。昇格と同じ文言・同じ位置。
  //   ★★ 行き先 (room_id) は固定しない —— 昇格では固定したが、道具では**モデルに選ばせたまま**にする
  //   (利用者判断 2026-09-06)。誤爆すれば別の部屋に出るが、承知の上。必要になったら固定する。
  if (name === 'send_message' && typeof args.content === 'string' && args.content.trim()) {
    args.content = withOriginMark(args.content);
  }

  // ★ #564 読める部屋は「会話している人と bot の両方が入っている部屋」。引けなければ今の部屋だけ
  if (entry.knownRoomIds === undefined || entry.knownRoomIds === null) entry.knownRoomIds = await loadKnownRoomIds(entry);
  const scoped = await scopeToolArgs(name, args, { currentRoomId: entry.roomId, known: entry.knownRoomIds, messageRoomOf });
  if (!scoped.ok) {
    logger.info(`[voice-chat] tool ${name} 呼ばずに返す (会話している人が入っていない部屋の投稿) session=${sessionId.slice(0, 8)}`);
    return res.json({ output: scoped.output, elapsed_ms: Date.now() - started });
  }
  args = scoped.args;

  // ★ #477 room_id: "current" はいまの部屋に置き換え、参加していない ID は呼ばずに正直に返す。
  //   AI が 36 文字の ID を写し間違え、本体の 403 を「権限がない」と受け取って答え続けたため (docs/08 §12.3)
  if (typeof args.room_id === 'string') {
    const resolved = resolveRoomArg(name, args, entry.roomId, entry.roomName, entry.knownRoomIds);
    if (!resolved.ok) {
      logger.info(`[voice-chat] tool ${name} 呼ばずに返す (参加していない room_id=${String(args.room_id).slice(0, 36)}) session=${sessionId.slice(0, 8)}`);
      return res.json({ output: resolved.output, elapsed_ms: Date.now() - started });
    }
    args = resolved.args;
  }

  try {
    let result = await entry.serverOf.get(name)!.callTool(name, args);
    if (name === 'list_rooms') result = filterListRooms(result, entry.knownRoomIds!);   // ★ #564
    const raw = typeof result === 'string' ? result : JSON.stringify(result);
    // ★ #432 画面がデータチャネルで送れる大きさに切る (超えると send が例外を出し「調べています…」で固まった)
    const capped = capToolOutput(raw);
    logger.info(`[voice-chat] tool ${name} ${Date.now() - started}ms bytes=${capped.originalBytes}${capped.truncated ? ' ★切った' : ''} session=${sessionId.slice(0, 8)}`);
    res.json({ output: capped.output, elapsed_ms: Date.now() - started, truncated: capped.truncated, original_bytes: capped.originalBytes });
  } catch (err) {
    // ★ 500 にしない。道具が失敗したことをモデルに伝えて、会話は続けさせる
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`[voice-chat] tool ${name} 失敗: ${message}`);
    res.json({ output: `道具の実行に失敗しました: ${message}`, elapsed_ms: Date.now() - started });
  }
});

/**
 * #477 / #564 読める部屋の ID を 1 回だけ引く: 会話している人と bot の両方が入っている部屋。
 * ★ 以前は bot が入っている部屋 (list_rooms) で、会話している人が入っていない部屋も読めた。引けなければ今の部屋だけ
 */
async function loadKnownRoomIds(entry: SessionEntry): Promise<Set<string>> {
  return requesterRoomIds(pool, config.TEALUS_BOT_ID || '', entry.userId, entry.roomId);
}

/** #564 投稿の部屋。引けなければ「どこでもない部屋」として断る側に倒す (無い投稿は null = 道具の返事に任せる) */
async function messageRoomOf(messageId: string): Promise<string | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId)) return null;
  try {
    const { rows } = await pool.query<{ room_id: string }>('SELECT room_id FROM messages WHERE id = $1', [messageId]);
    return rows[0]?.room_id ?? null;
  } catch {
    return 'unknown-room';
  }
}

/**
 * POST /voice-chat/promote — ★ 昇格 (R3、docs/08 §1.2.2)。
 *
 * 会話の中の「良かった 1 つ」を、**いま居るルーム**へ残す。
 *
 * ★★ **これが無い会話モードは作らない**、が設計書の成立条件。捨てるだけなら ChatGPT でよく、
 *   Tealus にしかできないのは「捨てる前提で話した中から、良かった 1 つを組織記憶へ上げる」こと。
 *
 * ★ **行き先は client に選ばせない。** 会話はそのルームから開いているので、昇格先はそのルーム。
 *   body に room_id が来ても無視する (session の room が唯一の正)。
 *
 * ★★★ **失敗は必ず返す。** tool-call は会話を止めないために失敗を飲み込むが、昇格は
 *   **残ったと思って残っていない**のが最悪なので、逆に必ずエラーにする。
 */
router.post('/promote', async (req, res) => {
  const userId = callerId(req);
  const { session_id: sessionId, text } = req.body || {};
  if (!userId) return res.status(401).json({ error: '認証が必要です' });

  // ★★ 失敗は必ず log に残す (#408)。実測で 7 回中 3 回失敗していたのに、
  //   サーバの log には成功 4 件しか無かった —— **返すことと、記録に残すことは別の仕事**。
  const short = String(sessionId).slice(0, 8);
  const entry = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
  if (!entry) {
    // ★ 台帳は in-memory なので、agent-server の再起動と 30 分の TTL で消える。
    //   利用者から見れば「さっきまで話せていたのに残せない」なので、**行動につながる文言**にする。
    logger.warn(`[voice-chat] 昇格を拒否 (台帳に session が無い): session=${short} by ${userId}`);
    return res.status(403).json({ error: '会話を開き直すと残せます (接続が切れました)' });
  }
  if (entry.userId !== userId) {
    // ★ こちらは文言を変えない。どの検査で落ちたかを外に教えない (tool-call と同じ方針)
    logger.warn(`[voice-chat] 昇格を拒否 (別の利用者の session): session=${short} by ${userId}`);
    return res.status(403).json({ error: 'この会話では残せません' });
  }
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) return res.status(400).json({ error: '残す内容がありません' });

  const server = entry.serverOf.get('send_message');
  if (!server) {
    // ★ 黙って捨てない。このルームでは送信の道具が使えない、と正直に返す
    logger.warn(`[voice-chat] 昇格できず (送信の道具がこのルームで使えない): room=${entry.roomId} by ${userId}`);
    return res.status(409).json({ error: 'このルームには残せません (送信の道具が使えません)' });
  }

  try {
    // ★ 由来が本文から読める印。ルームには普段の AI 応答も出るので、
    //   区別が付かないと後から見た人が「いつ誰が言ったのか」を追えなくなる。
    const content = withOriginMark(body);
    await (server as McpServerLike).callTool('send_message', { room_id: entry.roomId, content });
    logger.info(`[voice-chat] 昇格 room=${entry.roomId} ${body.length}字 by ${userId}`);
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`[voice-chat] 昇格に失敗: ${message}`);
    res.status(502).json({ error: `残せませんでした: ${message}` });
  }
});

/**
 * ★ 会話の逐語は 1 週間で消す (#389、利用者判断 2026-09-05)。
 *
 * ★★ 会話モードは「組織記憶に入れないための入口」で、会話はルームに 1 件も入らない
 *   —— **書かないことで捨てている**。ところが計測ログには逐語が丸ごと残っていた。
 *   docs/08 §11 が名指しで警告していた形:
 *
 *   > 「捨てる」をどこまで本当に捨てるか。**「使い捨て」を名乗って実は残っていると、
 *   >  信頼を一度で失う。中途半端が一番悪い**
 *
 * ★ 1 週間なのは、測り直し (§7-5) には足りて、溜め込みにはならない長さだから。
 * ★ `.jsonl` 以外には触らない。同じ置き場に別のものが来ても壊さないため。
 * ★ 失敗しても投げない。掃除で会話を止めない。
 */
export const VOICE_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function pruneVoiceChatLogs(dir: string, maxAgeMs: number, now: number = Date.now()): number {
  let removed = 0;
  try {
    if (!fs.existsSync(dir)) return 0;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      try {
        if (now - fs.statSync(full).mtimeMs <= maxAgeMs) continue;
        fs.unlinkSync(full);
        removed += 1;
      } catch (err) {
        logger.warn(`[voice-chat] 古いログを消せませんでした ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    logger.warn(`[voice-chat] ログの掃除に失敗: ${err instanceof Error ? err.message : String(err)}`);
  }
  return removed;
}

/** 会話ログの置き場 (書き込み・掃除の両方がここを見る) */
export function voiceChatLogDir(): string {
  return path.join(config.WORKSPACE_ROOT, '_voice-chat-logs');
}

/**
 * ★ 1 週間の約束を、会話モードが使われない間も守る (2026-09-27)。
 *
 * それまで掃除は書き込み時だけで (#407「常駐のタイマーを増やさないため」= 実装の都合)、
 * 9/18 以降 会話モードが使われず **9/13 の逐語が 14 日残っていた**。
 * 1 週間は利用者判断 (#389) なので、タイマーを避ける都合より約束を優先する。
 * ★ 起動時に 1 回 + 一定間隔。unref するのでプロセスの終了は妨げない。
 * @returns 止める関数 (テスト用)
 */
export function startVoiceLogJanitor({
  dir = voiceChatLogDir(), intervalMs = 6 * 60 * 60 * 1000, maxAgeMs = VOICE_LOG_RETENTION_MS,
}: { dir?: string; intervalMs?: number; maxAgeMs?: number } = {}): () => void {
  const run = () => {
    const removed = pruneVoiceChatLogs(dir, maxAgeMs);
    if (removed) logger.info(`[voice-chat] 期限切れの逐語を ${removed} 件消しました (定期)`);
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * POST /voice-chat/log — ブラウザ側の計測を受け取る (docs/08 §12.6)。
 * ★ 成立の基準 4 項目 (§7.1) を**あとから数えられる形**で残すための口。
 *   §2.2 と同じ段分けで集計できるよう、生のイベントをそのまま JSONL に落とす。
 */
router.post('/log', (req, res) => {
  const userId = callerId(req);
  const { session_id: sessionId, events } = req.body || {};
  if (!userId) return res.status(401).json({ error: '認証が必要です' });
  if (typeof sessionId !== 'string' || !Array.isArray(events)) {
    return res.status(400).json({ error: 'session_id と events が必要です' });
  }
  // ★ #459: session_id はそのままファイル名になる。形を見ないと `../` で置き場の外の
  //   任意の .jsonl (cc-queue 等) に追記できた。発行するのは randomUUID() だけなので UUID に限る。
  //   ★ 台帳に在るかは見ない —— stop() の記録は台帳が切れた後にも届く (#432)。
  if (!SESSION_ID_RE.test(sessionId)) {
    return res.status(400).json({ error: 'session_id の形が不正です' });
  }

  try {
    const dir = path.join(config.WORKSPACE_ROOT, '_voice-chat-logs');
    fs.mkdirSync(dir, { recursive: true });
    // ★ 掃除は書き込みのたびに行う (#389 でそう決めたが、#407 まで呼び忘れていた)。
    //   常駐のタイマーを増やさないため —— 会話を開かなければログも増えないので、
    //   書き込み時に掃除すれば足りる。
    const removed = pruneVoiceChatLogs(dir, VOICE_LOG_RETENTION_MS);
    if (removed) logger.info(`[voice-chat] 期限切れの逐語を ${removed} 件消しました`);
    const line = JSON.stringify({
      session_id: sessionId,
      user_id: userId,
      room_id: sessions.get(sessionId)?.roomId ?? null,
      received_at: new Date().toISOString(),
      events,
    });
    fs.appendFileSync(path.join(dir, `${sessionId}.jsonl`), `${line}\n`, 'utf8');
    res.json({ ok: true });
  } catch (err) {
    // 計測が落ちても会話は止めない
    logger.warn(`[voice-chat] log 書き込み失敗: ${err instanceof Error ? err.message : String(err)}`);
    res.json({ ok: false });
  }
});
