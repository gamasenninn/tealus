/**
 * LH の「書かない鍵」で止めた書く要求に、本番の成功と同じ形の返事を作る (12-15 23:35 小野さん「A」)。
 *
 * ★ 道具 (tealus-mcp) は本体の返事の JSON をそのまま AI に見せる。前は「試験なので書いていません」と返していたので、
 *   AI が答えに「試験設定のため追加されませんでした」と書いた = 本番と答えが変わり、点を比べる意味が薄れる。
 * ★ 形は本体の口の成功の返事に合わせる (server/src/routes の bot.mts・tasks.mts・messages.mts・rooms.mts)。
 *   止めたことは中継の記録 ([LH] 書かない中継) にだけ残す。返事には「試験」「dry」を一切入れない (テストで固定)
 * ★ 番号・id は作り物。本体には何も無いので、AI が続けてその番号を読みに行くと見つからない (段階 1 の採点で気をつける)
 */

export interface DryRunReplyArgs {
  method: string;
  /** query を除いた道 (/api/…) */
  path: string;
  /** JSON の本文 (読めなかった・添付なら undefined) */
  body: unknown;
  now: Date;
  newId: () => string;
}

export interface DryRunReply {
  status: number;
  body: Record<string, any>;
}

type Body = Record<string, unknown>;
const obj = (b: unknown): Body => (b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** 作り物のタスクの番号。本番の番号 (数百) と重ならないよう 9000 番台から */
let fakeTaskNumber = 9000;

function message(a: DryRunReplyArgs, fields: Body) {
  const at = a.now.toISOString();
  return {
    id: a.newId(), room_id: null, sender_id: null, content: '', type: 'text', reply_to: null,
    is_deleted: false, created_at: at, updated_at: at, is_edited: false, is_published: false, forwarded_from: null,
    ...fields,
  };
}

function task(a: DryRunReplyArgs, fields: Body) {
  const at = a.now.toISOString();
  return {
    id: a.newId(), owner_id: null, number: ++fakeTaskNumber, room_id: null, room_name: null, source_room_id: null, source_room_name: null,
    title: '', note: null, section: 'do', status: 'open', source_message_ids: [], ai_suggests_done: false, created_by: null,
    done_at: null, done_by: null, sort_order: 0, due_date: null, held_at: null, shared: false, created_at: at, updated_at: at,
    ...fields,
  };
}

export function dryRunReply(a: DryRunReplyArgs): DryRunReply {
  const b = obj(a.body);
  const m = a.method.toUpperCase();
  const p = a.path.replace(/\/+$/, '');
  let g: RegExpMatchArray | null;

  if (m === 'POST' && p === '/api/bot/push') {
    return { status: 201, body: { message: message(a, { room_id: str(b.room_id), content: str(b.content) ?? '', type: str(b.type) ?? 'text', reply_to: str(b.reply_to) }) } };
  }
  if (m === 'POST' && (p === '/api/bot/push-image' || p === '/api/bot/push-file')) {
    const msg = message(a, { type: p.endsWith('image') ? 'image' : 'file' });
    return { status: 201, body: { message: msg, media: [{ id: a.newId(), message_id: msg.id }] } };
  }
  if (m === 'POST' && p === '/api/bot/tasks') {
    const { title, note, section, room_id, due_date, shared, source_message_ids } = b;
    return { status: 201, body: { task: task(a, {
      title: str(title) ?? '', note: str(note), section: str(section) ?? 'do', room_id: str(room_id), due_date: str(due_date),
      shared: shared === true, source_message_ids: Array.isArray(source_message_ids) ? source_message_ids : [],
    }) } };
  }
  if (m === 'PATCH' && (g = p.match(/^\/api\/bot\/tasks\/([^/]+)$/))) {
    const asNumber = /^\d+$/.test(g[1]) ? Number(g[1]) : undefined;
    const { for_user_id: _ignored, ...fields } = b;
    return { status: 200, body: { task: task(a, { ...(asNumber ? { number: asNumber } : { id: g[1] }), ...fields }) } };
  }
  if (m === 'PUT' && (g = p.match(/^\/api\/rooms\/([^/]+)\/messages\/([^/]+)$/))) {
    return { status: 200, body: { message: message(a, { id: g[2], room_id: g[1], content: str(b.content) ?? '', is_edited: true }) } };
  }
  if (m === 'POST' && p === '/api/bot/mark-read') {
    const ids = Array.isArray(b.message_ids) ? b.message_ids : [];
    return { status: 200, body: { success: true, count: ids.length, ignored: 0, rooms: ids.length ? 1 : 0 } };
  }
  if (m === 'POST' && /^\/api\/bot\/rooms\/[^/]+\/join$/.test(p)) {
    return { status: 200, body: { success: true } };
  }
  if (m === 'POST' && p === '/api/rooms') {
    const at = a.now.toISOString();
    return { status: 201, body: { room: { id: a.newId(), name: str(b.name) ?? '', type: str(b.type) ?? 'group', created_at: at, updated_at: at }, members: [], same_name_rooms: 0 } };
  }
  if (m === 'DELETE' && (g = p.match(/^\/api\/rooms\/([^/]+)$/))) {
    return { status: 200, body: { success: true, room_id: g[1] } };
  }
  if (m === 'POST' && /^\/api\/bot\/messages\/[^/]+\/transcribe$/.test(p)) {
    // ★ 文字起こしはお金がかかり、結果を本体に書くので流さない。「まだ処理中」の形で返す (本番でも起こりうる返事)
    return { status: 200, body: { status: 'pending', message_type: 'voice', formatted_text: null, raw_text: null, language: 'ja', cached: false } };
  }
  return { status: 200, body: { success: true } };
}
