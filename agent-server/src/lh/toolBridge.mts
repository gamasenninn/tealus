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

type Content = { type: string; text?: string; mimeType?: string };
export interface McpLike {
  listTools(): Promise<{ tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> }>;
  callTool(req: { name: string; arguments: Record<string, unknown> }): Promise<{ content?: Content[]; isError?: boolean }>;
  close(): Promise<void>;
}

export interface Bridge extends LoopTools {
  /** 許可の外で断った道具の名前 (呼ばれた順) */
  refused: string[];
  close(): Promise<void>;
}

function fixArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'get_messages' && typeof args.limit === 'number' && args.limit < GET_MESSAGES_MIN_LIMIT) return { ...args, limit: GET_MESSAGES_MIN_LIMIT };
  return args;
}

function toText(content: Content[] = []): string {
  return content.map((c) => {
    if (c.type === 'text') return c.text ?? '';
    if (c.type === 'image') return `[画像 (${c.mimeType ?? '種類不明'})。中身はこの AI には見られません]`;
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
async function relaxSearch(client: McpLike, args: Record<string, unknown>, text: string): Promise<string> {
  const first = parseResults(text);
  const q = typeof args.q === 'string' ? args.q : '';
  const words = q.split(/[\s　]+/).filter(Boolean);
  if (!first || first.results.length > 0 || words.length < 2) return text;
  const seen = new Set<string>();
  const merged: Array<Record<string, unknown>> = [];
  for (const w of words.slice(0, SEARCH_MAX_WORDS)) {
    const r = await client.callTool({ name: 'search_messages', arguments: { ...args, q: w } });
    const j = r.isError ? null : parseResults(toText(r.content));
    for (const hit of j?.results ?? []) {
      const id = String(hit.message_id ?? hit.id ?? JSON.stringify(hit));
      if (!seen.has(id)) { seen.add(id); merged.push(hit); }
    }
  }
  const used = words.slice(0, SEARCH_MAX_WORDS).join('」「');
  if (!merged.length) return `(ハーネスから: 「${q}」は 0 件。言葉ごとに探しても 0 件でした: 「${used}」)
${text}`;
  return `(ハーネスから: 「${q}」では 0 件だったので、言葉ごとに「${used}」で探して合わせました)
${JSON.stringify({ results: merged }, null, 2)}`;
}

export async function bridgeFromClients(entries: Array<{ client: McpLike; allow: readonly string[] }>): Promise<Bridge> {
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
  return {
    specs,
    refused,
    async call(name, args) {
      const client = owner.get(name);
      if (!client) {
        refused.push(name);
        throw new Error(`道具「${name}」は許可されていないので呼びません`);
      }
      const fixed = fixArgs(name, args);
      const r = await client.callTool({ name, arguments: fixed });
      const text = toText(r.content);
      if (r.isError) return `エラー: ${text}`;
      if (name === 'search_messages') return relaxSearch(client, fixed, text);
      return text;
    },
    async close() {
      await Promise.allSettled(entries.map((e) => e.client.close()));
    },
  };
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
