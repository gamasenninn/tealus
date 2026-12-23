/**
 * LH 段階 4 (docs/18 §4.2・§4.9・§6.8) — 道具の橋: MCP の道具を許可リストに絞って、ローカルのループ (localLoop) へ渡す。
 *
 * 12-18 fable の監査 (A2〜A5・D) で決めたこと:
 * - tealus は読むだけの 6 つ (LOCAL_TEALUS_TOOLS)。get_message_edit_history は全文と動画の文字起こしを取るので要る
 * - transcribe_media は入れない (POST。書かない鍵では作り物の「処理中」が返り、本物は外の文字起こしへ出る)
 * - generate_and_send_image (OpenAI へ出る) と read_document の vision (Gemini へ出る) を防ぐため、
 *   tealus-mcp には tealusMcpToolEnv() の鍵を渡さない (openTealusBridge)。read_document は鍵が無ければ手元で読むだけ
 * - 許可リストは「見せない」だけでなく、呼ぶ直前にも名前で断る (モデルが名前を作ることがある)。断った名前を残す
 * - 画像は中身 (base64) を渡さず 1 行に置き換える (32k の枠を埋めて前置きが黙って切られる)
 * - get_messages の limit に下限 20 (§6.9: limit:1 しか取らず、言葉で言っても直らなかった → 道具の形で助ける)
 */
import type { LoopTools } from './localLoop.mts';
import type { ToolSpec } from './modelPort.mts';

export const LOCAL_TEALUS_TOOLS: readonly string[] = ['list_rooms', 'get_messages', 'search_messages', 'get_message_edit_history', 'get_message_media', 'read_document'];
/** 借りた社内 DB (borrowTools の dbhub、読むだけの設定で起こす) から出してよい道具 */
export const LOCAL_DBHUB_TOOLS: readonly string[] = ['execute_sql', 'search_objects'];

const GET_MESSAGES_MIN_LIMIT = 20;

type Content = { type: string; text?: string; mimeType?: string; data?: string };
/** ★ 12-19: 1 回の呼び出しで見せる画像の上限 (枠を埋めない) */
export const VISION_MAX_IMAGES = 3;
export interface McpLike {
  listTools(): Promise<{ tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> }>;
  callTool(req: { name: string; arguments: Record<string, unknown> }): Promise<{ content?: Content[]; isError?: boolean }>;
  close(): Promise<void>;
}

export interface Bridge extends LoopTools {
  /** 許可の外で断った道具の名前 (呼ばれた順) */
  refused: string[];
  /** ★ 12-23 目が無い便で、渡せなかった画像の数 (docs/18 §6.11 のやり直しに使う) */
  hiddenImages?: number;
  close(): Promise<void>;
}

function fixArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'get_messages' && typeof args.limit === 'number' && args.limit < GET_MESSAGES_MIN_LIMIT) return { ...args, limit: GET_MESSAGES_MIN_LIMIT };
  return args;
}

function toText(content: Content[] = [], vision = false): string {
  return content.map((c) => {
    if (c.type === 'text') return c.text ?? '';
    if (c.type === 'image') return vision && c.data ? `[画像 (${c.mimeType ?? '種類不明'})。下に添えます]` : `[画像 (${c.mimeType ?? '種類不明'})。中身はこの AI には見られません]`;
    return `[${c.type} (中身はこの AI には見られません)]`;
  }).join('\n');
}

const SEARCH_MAX_WORDS = 3;

function parseResults(text: string): { results: Array<Record<string, unknown>> } & Record<string, unknown> | null {
  try {
    const j = JSON.parse(text) as { results?: unknown };
    return Array.isArray(j.results) ? (j as { results: Array<Record<string, unknown>> }) : null;
  } catch { return null; }
}

/**
 * ★ 12-18: 本体の検索は語句全体を 1 つの ILIKE で当てる (server/src/routes/search.mts)。「目標 いくら」は 0 件になり、
 * gemma4:e4b は 0 件で諦める (「言葉を減らして」と添えても探し直さなかった)。→ ハーネスが言葉ごと (3 語まで) に探して合わせる
 */
type Hit = Record<string, unknown>;

async function searchOnce(client: McpLike, args: Record<string, unknown>): Promise<Hit[]> {
  const r = await client.callTool({ name: 'search_messages', arguments: args });
  return r.isError ? [] : (parseResults(toText(r.content))?.results ?? []);
}

async function searchByWords(client: McpLike, args: Record<string, unknown>, words: string[]): Promise<Hit[]> {
  const seen = new Set<string>();
  const merged: Hit[] = [];
  for (const w of words.slice(0, SEARCH_MAX_WORDS)) {
    for (const hit of await searchOnce(client, { ...args, q: w })) {
      const id = String(hit.message_id ?? hit.id ?? JSON.stringify(hit));
      if (!seen.has(id)) { seen.add(id); merged.push(hit); }
    }
  }
  return merged;
}

const WIDEN_DAYS = 7;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/;
const DAY_MS = 86_400_000;

function parseNaive(v: unknown): number | null {
  const m = typeof v === 'string' ? DATE_RE.exec(v) : null;
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) : null;
}
function formatNaive(t: number): string {
  return new Date(t).toISOString().slice(0, 19);
}

/** ★ 12-18 B: since / until を前後 7 日に広げた引数。日付の指定が無い・読めなければ null */
function widenDates(args: Record<string, unknown>): Record<string, unknown> | null {
  const since = parseNaive(args.since);
  const until = parseNaive(args.until);
  if (since === null && until === null) return null;
  const from = since ?? (until as number) - DAY_MS;
  const to = until ?? (since as number) + DAY_MS;
  return { ...args, since: formatNaive(from - WIDEN_DAYS * DAY_MS), until: formatNaive(to + WIDEN_DAYS * DAY_MS) };
}

/**
 * search_messages が 0 件のとき、ハーネスが探し直す (gemma4:e4b は 0 件で諦める。言葉で促しても探し直さなかった)
 * 1. 言葉が複数なら言葉ごと (3 語まで) に探して合わせる (本体の検索は語句全体を 1 つの ILIKE で当てる、server/src/routes/search.mts)
 * 2. ★ 12-18 B: まだ 0 件で日付の指定があれば、前後 7 日に広げる。出た物は「別の日の物」と書き添える
 *    (前提が崩れる問い: 「12月10日の動画」が無いとき「10 日は無いが 16 日ならある」と言えるように。依頼の日の物として扱わせない)
 */
async function relaxSearch(client: McpLike, args: Record<string, unknown>, text: string): Promise<string> {
  const first = parseResults(text);
  if (!first || first.results.length > 0) return text;
  const q = typeof args.q === 'string' ? args.q : '';
  const words = q.split(/[\s　]+/).filter(Boolean);
  const used = words.slice(0, SEARCH_MAX_WORDS).join('」「');
  const notes: string[] = [];
  let results: Hit[] = [];
  if (words.length >= 2) {
    results = await searchByWords(client, args, words);
    notes.push(results.length ? `「${q}」では 0 件だったので、言葉ごとに「${used}」で探して合わせました` : `「${q}」は 0 件。言葉ごとに探しても 0 件でした: 「${used}」`);
  }
  if (!results.length) {
    const wide = widenDates(args);
    if (wide) {
      results = words.length >= 2 ? await searchByWords(client, wide, words) : await searchOnce(client, wide);
      notes.push(results.length
        ? `指定の日付では 0 件だったので、前後 ${WIDEN_DAYS} 日 (${wide.since}〜${wide.until}) に広げました。ここに出たのは別の日の物です。依頼の日の物として扱わず、「その日は無いが、近い日にこれがある」と示すこと`
        : `前後 ${WIDEN_DAYS} 日に広げても 0 件でした`);
    }
  }
  if (!notes.length) return text;
  return `(ハーネスから: ${notes.join('。')})\n${results.length ? JSON.stringify({ results }, null, 2) : text}`;
}

/**
 * ★ 12-18: execute_sql の結果の頭に行数を書く。結果は長いとループが切るので、モデルは全部の行を見られない
 * (qwen3.5:9b が 25 行の結果を「13,722 件」と答えた。行数は結果の末尾の count にあるが、切られて見えない)
 */
function withRowCounts(text: string): string {
  let counts: number[];
  try {
    const j = JSON.parse(text) as { data?: { statements?: Array<{ rows?: unknown[]; count?: unknown }> } };
    const st = j.data?.statements;
    if (!Array.isArray(st) || !st.length) return text;
    counts = st.map((s) => (typeof s.count === 'number' ? s.count : Array.isArray(s.rows) ? s.rows.length : 0));
  } catch {
    return text;
  }
  const list = counts.length === 1 ? `${counts[0]} 行` : counts.map((n, i) => `${i + 1} つ目 ${n} 行`).join('・');
  return `(ハーネスから: 結果は ${list}。数を答えるときはこの行数を使うこと)\n${text}`;
}

const FULLTEXT_MAX_HITS = 3;
const FULLTEXT_CHARS = 2_500;

/**
 * ★ 12-18: 検索で当たった投稿が 3 件までなら、全文 (get_message_edit_history の current_content) を後ろに添える。
 * 手元のモデルは検索の抜き出し (約 200 字) だけで答え、全文を読みに行かない。抜き出しでは表の見出しが切れ、
 * 「| 11月 | 1,923万円 | 5,473万円 |」(過去の 14 日時点と 28〜29 日時点の実績) を「11 月の売上予測」と読んだ
 */
async function withFullText(reader: McpLike, out: string): Promise<string> {
  const json = out.replace(/^(\(ハーネスから:[^\n]*\n)+/, '');
  const hits = parseResults(json)?.results ?? [];
  if (!hits.length || hits.length > FULLTEXT_MAX_HITS) return out;
  const parts: string[] = [];
  for (const h of hits) {
    const id = String(h.message_id ?? h.id ?? '');
    if (!id) continue;
    const r = await reader.callTool({ name: 'get_message_edit_history', arguments: { message_id: id } }).catch(() => null);
    if (!r || r.isError) continue;
    let body = toText(r.content);
    try {
      const j = JSON.parse(body) as { current_content?: unknown; created_at_local?: unknown };
      if (typeof j.current_content === 'string') body = `(${String(j.created_at_local ?? '')})\n${j.current_content}`;
    } catch { /* そのまま */ }
    parts.push(`--- 全文 id=${id}\n${body.length > FULLTEXT_CHARS ? `${body.slice(0, FULLTEXT_CHARS)}…(長いので切りました)` : body}`);
  }
  if (!parts.length) return out;
  return `${out}\n\n(ハーネスから: 当たった ${parts.length} 件の全文を添えます。抜き出しでなく全文 (表の見出しなど) で読むこと)\n${parts.join('\n\n')}`;
}

export async function bridgeFromClients(entries: Array<{ client: McpLike; allow: readonly string[] }>, opts: { fullText?: boolean; vision?: boolean } = {}): Promise<Bridge> {
  const owner = new Map<string, McpLike>();
  const specs: ToolSpec[] = [];
  for (const { client, allow } of entries) {
    const { tools } = await client.listTools();
    for (const t of tools) {
      if (!allow.includes(t.name) || owner.has(t.name)) continue;
      owner.set(t.name, client);
      specs.push({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } } });
    }
  }
  const refused: string[] = [];
  let images: string[] = [];
  const bridge: Bridge = {
    specs,
    refused,
    hiddenImages: 0,
    takeImages() { const out = images; images = []; return out; },
    async call(name, args) {
      const client = owner.get(name);
      if (!client) {
        refused.push(name);
        throw new Error(`道具「${name}」は許可されていないので呼びません`);
      }
      const fixed = fixArgs(name, args);
      const r = await client.callTool({ name, arguments: fixed });
      const text = toText(r.content, opts.vision);
      if (opts.vision) images = (r.content ?? []).filter((c) => c.type === 'image' && c.data).map((c) => c.data as string).slice(0, VISION_MAX_IMAGES);
      else bridge.hiddenImages = (bridge.hiddenImages ?? 0) + (r.content ?? []).filter((c) => c.type === 'image').length;
      if (r.isError) return `エラー: ${text}`;
      if (name === 'search_messages') {
        const relaxed = await relaxSearch(client, fixed, text);
        const reader = owner.get('get_message_edit_history');
        return opts.fullText && reader ? withFullText(reader, relaxed) : relaxed;
      }
      if (name === 'execute_sql') return withRowCounts(text);
      return text;
    },
    async close() {
      await Promise.allSettled(entries.map((e) => e.client.close()));
    },
  };
  return bridge;
}

export interface ServerDef { command: string; args: string[]; env: Record<string, string> }

/** MCP の公式部品で stdio の子を起こしてつなぐ。子の環境は渡したものだけ (引き継がない) */
export async function connectStdio(name: string, def: ServerDef, timeoutMs = 60_000): Promise<McpLike> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: def.command, args: def.args, env: def.env, stderr: 'ignore' });
  const client = new Client({ name: `lh-local-${name}`, version: '0.1.0' });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`道具 ${name} が ${timeoutMs / 1000} 秒で付きませんでした`)), timeoutMs); }),
    ]);
  } catch (err) {
    await client.close().catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return client as unknown as McpLike;
}
