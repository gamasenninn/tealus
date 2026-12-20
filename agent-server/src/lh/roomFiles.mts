/**
 * ★ 12-20 LH 案 A (docs/18 §4.8、小野さん 12-20 00:09「作ってよいです」): 部屋の添付を箱の /work に置く道具。
 *
 * - list_room_files: 本体の GET /api/bot/rooms/:id/files (ギャラリーと同じ並び) を、頼んだ人の鍵の中継で引く。
 *   本体が「頼んだ人が入っている部屋」に絞る (scopeByRoom)。動画・音声は出ない
 * - put_file_in_work: GET /api/bot/messages/:id/media?index=N (tealus MCP の get_message_media と同じ口・同じ判定) で中身を取り、
 *   番の箱の中の Python で /work に書く。★ 中身は AI の文に通さない (大きな表でも崩れない)・この PC のフォルダも通さない
 * - ★ 書く台本は O_EXCL | O_NOFOLLOW (前の run_python が同じ名前のリンクを置いていても、その先に書かない)。名前は safeName を通した物だけ
 * - 置いたファイルの sha256 を ws.placed に残し、変えていなければ部屋に出し直さない (shellBox の copyOutputs)
 * ★ 箱のネットは閉じたまま。取るのはハーネス (agent-server の中) で、行き先は同じマシンの中継だけ
 */
import crypto from 'node:crypto';
import path from 'node:path';
import type { Bridge } from './toolBridge.mts';
import { openWorkspace, realDocker, safeName, type DockerRunner, type Workspace } from './shellBox.mts';

/** 1 便で置けるファイルの数・合計の大きさ (1 個は本体が 10MB まで。/work は 200MB) */
export const ROOM_FILES_MAX = 5;
export const ROOM_FILES_MAX_BYTES = 50 * 1024 * 1024;
const LIST_LIMIT = 30;

/** 番の箱の中で /work に書く台本 (1 行・二重引用符なし = Windows の引数で崩れない)。名前は引数、中身は標準入力の base64 */
export const PUT_SCRIPT = "import sys, os, base64; d = base64.b64decode(sys.stdin.buffer.read()); fd = os.open('/work/' + sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600); f = os.fdopen(fd, 'wb'); f.write(d); f.close(); print(len(d))";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type FetchJson = (url: string, token: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
const realFetch: FetchJson = (url, token) => fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
/**
 * ★ 監査 (12-20) 直すべき 1: 中継は資格を足さない (scopedProxy) ので、tealus MCP と同じく bot の口座で中継の先にログインして Bearer を付ける
 * (tealus-mcp の tealusClient.js と同じ形。中継が頼んだ人の印を付けるので、読める範囲は頼んだ人の部屋だけのまま)
 */
async function realLogin(keyUrl: string): Promise<string> {
  const config = await import('../config.mts');
  if (!config.TEALUS_BOT_ID || !config.TEALUS_BOT_PASS) throw new Error('TEALUS_BOT_ID / TEALUS_BOT_PASS がありません');
  const r = await fetch(`${keyUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login_id: config.TEALUS_BOT_ID, password: config.TEALUS_BOT_PASS }), signal: AbortSignal.timeout(30_000) });
  const j = (await r.json().catch(() => ({}))) as { token?: unknown };
  if (!r.ok || typeof j.token !== 'string') throw new Error(`ログインできません (${r.status})`);
  return j.token;
}

/** 依頼の中の返信先 (dispatcher の buildReplyToHint が書く「対象 message (id="…")」) */
export function replyTargetId(request: string): string | undefined {
  return /対象 message \(id="([0-9a-fA-F-]{36})"/.exec(request)?.[1];
}

function jst(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '';
}

interface FileRow { message_id: string; index: number; file_name: string; mime_type: string; file_size: number; created_at: string; sender_display_name: string }

const SPECS = [
  {
    type: 'function' as const,
    function: {
      name: 'list_room_files',
      description: 'この部屋に添付されたファイル (Excel・PDF・CSV・画像など) を新しい順に一覧する。中身を箱で扱うときは、ここで message_id と index を見つけて put_file_in_work で /work に置く。',
      parameters: { type: 'object', properties: { category: { type: 'string', enum: ['document', 'all'], description: 'document なら画像を除く (既定 all)' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'put_file_in_work',
      description: '部屋の添付ファイルを箱の /work に置く (中身はこの道具の結果には出ない)。置いた後、run_python で /work/名前 を開いて読む。置いたまま変えていないファイルは部屋に出し直さない。',
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: '添付のある投稿の ID (list_room_files の message_id)' },
          index: { type: 'number', description: '投稿の中の何番目の添付か (list_room_files の index、既定 0)' },
        },
        required: ['message_id'],
      },
    },
  },
];

/** 使えない名前を替える・同じ名前は (2) を付ける */
function placeName(raw: string, taken: string[], n: number): string {
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(raw)?.[0] ?? '';
  let name = safeName(raw) ? raw : `file${n}${ext}`;
  if (taken.includes(name)) {
    const stem = name.slice(0, name.length - path.extname(name).length);
    for (let i = 2; ; i++) { const c = `${stem} (${i})${path.extname(name)}`; if (!taken.includes(c)) { name = c; break; } }
  }
  return name;
}

export function withRoomFiles(bridge: Bridge, o: { keyUrl: string; roomId: string; ws: Workspace; docker?: DockerRunner; fetchJson?: FetchJson; login?: (keyUrl: string) => Promise<string>; replyTo?: string }): Bridge {
  const docker = o.docker ?? realDocker;
  const get = o.fetchJson ?? realFetch;
  const login = o.login ?? realLogin;
  let token: string | null = null;
  let count = 0;
  let bytes = 0;
  const read = async (url: string): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; text: string }> => {
    try {
      token ??= await login(o.keyUrl);
      const r = await get(url, token);
      const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) return { ok: false, text: `エラー: 本体が断りました (${r.status}${typeof body.error === 'string' ? ` ${body.error}` : ''})` };
      return { ok: true, body };
    } catch (err) {
      return { ok: false, text: `エラー: 本体に届きませんでした (${err instanceof Error ? err.message : String(err)})` };
    }
  };
  return {
    ...bridge,
    specs: [...bridge.specs, ...SPECS],
    async call(name, args) {
      if (name === 'list_room_files') {
        const cat = args.category === 'document' ? '&category=document' : '';
        const r = await read(`${o.keyUrl}/api/bot/rooms/${o.roomId}/files?limit=${LIST_LIMIT}${cat}`);
        if (!r.ok) return r.text;
        const files = Array.isArray(r.body.files) ? (r.body.files as FileRow[]) : [];
        if (!files.length) return 'この部屋に添付はありません';
        return [
          `この部屋の添付 (新しい順、${files.length} 件${r.body.has_more ? '・もっと古い物もある' : ''})`,
          ...files.map((f) => `- message_id=${f.message_id} index=${f.index} ${f.file_name} (${f.file_size} バイト・${jst(f.created_at)}・${f.sender_display_name})${f.message_id === o.replyTo ? ' ★ 依頼が返信している投稿' : ''}`),
        ].join('\n');
      }
      if (name === 'put_file_in_work') {
        const id = typeof args.message_id === 'string' ? args.message_id.trim() : '';
        if (!UUID.test(id)) return 'エラー: message_id が投稿の ID の形ではありません (list_room_files の message_id を使う)';
        const index = Number.isInteger(args.index) && (args.index as number) >= 0 ? (args.index as number) : 0;
        // ★ 12-20 監査 4 周目 任意: 箱を止められなかった置き場には置かない (run_python と同じ)
        if (o.ws.broken) return 'エラー: 前の箱を止められなかったので、この置き場にはもうファイルを置きません';
        if (count >= ROOM_FILES_MAX) return `エラー: この依頼で置けるファイルは ${ROOM_FILES_MAX} 個までの上限です。いま /work にある物で進めること`;
        const r = await read(`${o.keyUrl}/api/bot/messages/${id}/media?index=${index}`);
        if (!r.ok) return r.text;
        const b64 = typeof r.body.data_base64 === 'string' ? r.body.data_base64 : '';
        const raw = typeof r.body.file_name === 'string' ? r.body.file_name : '';
        if (!b64) return `エラー: ${raw || 'この添付'} の中身を取れませんでした${typeof r.body.error === 'string' ? ` (${r.body.error})` : ''}`;
        const data = Buffer.from(b64, 'base64');
        if (bytes + data.length > ROOM_FILES_MAX_BYTES) return `エラー: 置くファイルの合計が上限 (${ROOM_FILES_MAX_BYTES / 1024 / 1024}MB) を超えます`;
        try {
          await openWorkspace(o.ws, { docker });
        } catch (err) {
          return `エラー: 作業の置き場を作れませんでした (${err instanceof Error ? err.message : String(err)})`;
        }
        o.ws.placed ??= Object.create(null) as Record<string, string>;   // ★ 監査の任意 2: __proto__ という名前でも残る
        const fname = placeName(raw, Object.keys(o.ws.placed), count + 1);
        const w = await docker.exec(['exec', '-i', '-w', '/', o.ws.holder, 'python3', '-I', '-c', PUT_SCRIPT, fname], { timeoutMs: 60_000, maxChars: 2_000, input: b64 }).catch((err: unknown) => ({ code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err), timedOut: false, truncated: false }));
        if (w.code !== 0) return `エラー: /work に書けませんでした (${w.stderr.trim().split('\n').pop() || w.code})`;
        count++;
        bytes += data.length;
        o.ws.placed[fname] = crypto.createHash('sha256').update(data).digest('hex');
        return `/work/${fname} に置きました (${data.length} バイト${fname !== raw ? `、元の名前は ${raw}` : ''})。run_python で開いて読むこと`;
      }
      return bridge.call(name, args);
    },
  };
}
