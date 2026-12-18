/**
 * #564 AI が読める部屋を「頼んだ人が入っている部屋」に絞る。
 *
 * ★ AI の道具 (tealus-mcp) は bot の資格で本体を呼ぶので、本体からは誰の依頼かが見えなかった。
 *   agent-server の中継が `X-Tealus-Requester: <依頼した人の ID>` を付け、bot の読み取りの口をその人が入っている部屋に絞る。
 * ★ ヘッダが無ければ今までどおり (cc ブリッジ・LINE などの bot)。
 * ★★ この印は**絞る方向にしか効かない**: どの口も「bot が入っている部屋」で既に絞っていて、その上に重ねるだけ。
 *   bot が自分で付けても、自分が読める範囲より広くはならない (= 認証の代わりではない)
 * 設計: docs/03「AI が読める部屋は『頼んだ人が入っている部屋』だけ」
 */
import type { Request, Response, NextFunction } from 'express';
import { runAsSystem } from '../db/userContext.mts';
import { pool } from '../db/pool.mts';
import { isUuid } from '../utils/uuid.mts';
import { isRoomMember } from './roomMembership.mts';

export const REQUESTER_HEADER = 'x-tealus-requester';
const DENIED = '依頼した人がこのルームのメンバーではありません';
/**
 * ★ 12-18 LH「外に出さない」の札 (docs/18 §4.9)。手元の AI の便だけ、中継 (agent-server の scopedProxy) が鍵から付ける。
 * 頼んだ人の印があってこれが無い便 = 外の AI の便。札のある部屋 (rooms.ai_local_only) を見せない
 */
export const LOCAL_RUN_HEADER = 'x-tealus-local-run';
const LOCAL_ONLY_DENIED = 'この部屋は「外に出さない」部屋なので、外の AI からは読めません';

/** ヘッダを読んで res.locals.requesterId に置く。形が崩れていれば 400 (黙って絞らずに通さない) */
export function readRequester(req: Request, res: Response, next: NextFunction): Response | void {
  const v = req.get(REQUESTER_HEADER);
  if (v === undefined) return next();
  if (!isUuid(v)) return res.status(400).json({ error: `${REQUESTER_HEADER} が ID の形ではありません` });
  res.locals.requesterId = v;
  const local = req.get(LOCAL_RUN_HEADER);
  if (local !== undefined) {
    if (local !== '1') return res.status(400).json({ error: `${LOCAL_RUN_HEADER} は 1 だけです` });
    res.locals.requesterLocalRun = true;
  }
  next();
}

/** ★ 12-18 LH: 札のある部屋を隠すか (頼んだ人の印があり、手元の AI の便でない = 外の AI の便) */
export function hidesLocalOnly(res: Response): boolean {
  return requesterOf(res) !== null && res.locals.requesterLocalRun !== true;
}

/** ★ 12-18 LH: 札のある部屋か (列が無い間 = migration 058 の前は false) */
async function isLocalOnlyRoom__inner(roomId: string): Promise<boolean> {
  const { rows } = await pool.query<{ v: boolean | null }>(`SELECT (to_jsonb(r) ->> 'ai_local_only')::boolean AS v FROM rooms r WHERE r.id = $1`, [roomId]);
  return rows[0]?.v === true;
}
function isLocalOnlyRoom(roomId: string): Promise<boolean> { return runAsSystem(() => isLocalOnlyRoom__inner(roomId)); }

export function requesterOf(res: Response): string | null {
  return typeof res.locals.requesterId === 'string' ? res.locals.requesterId : null;
}

async function requesterIn__inner(roomId: string, requesterId: string): Promise<boolean> {
  return isRoomMember(roomId, requesterId);
}

/**
 * room_id (query / body) / :id (部屋) の口の前に置く。依頼した人が入っていなければ 403
 * ★ body は書き込みの口 (投稿・画像・ファイル・読み上げ)。multipart の口は multer の後に置く (セキュリティチェックループの C)
 */
export function scopeByRoom(from: 'query' | 'param' | 'body') {
  return async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
    const requesterId = requesterOf(res);
    const raw = from === 'query' ? req.query.room_id : from === 'body' ? (req.body as { room_id?: unknown } | undefined)?.room_id : req.params.id;
    const roomId = String(raw ?? '');
    if (!requesterId || !roomId || !isUuid(roomId)) return next();   // 部屋の指定が無い・形が違うのは各口に任せる
    if (!(await requesterIn(roomId, requesterId))) return res.status(403).json({ error: DENIED });
    if (hidesLocalOnly(res) && (await isLocalOnlyRoom(roomId))) return res.status(403).json({ error: LOCAL_ONLY_DENIED });
    next();
  };
}

/** :id (投稿) の口の前に置く。投稿の部屋に依頼した人が入っていなければ 403 */
export async function scopeByMessage(req: Request, res: Response, next: NextFunction): Promise<Response | void> {
  const requesterId = requesterOf(res);
  const messageId = String(req.params.id ?? '');
  if (!requesterId || !isUuid(messageId)) return next();
  const { rows } = await pool.query<{ room_id: string }>('SELECT room_id FROM messages WHERE id = $1', [messageId]);
  if (!rows.length) return next();   // 無い投稿は各口の 404 に任せる
  if (!(await requesterIn(rows[0].room_id, requesterId))) return res.status(403).json({ error: DENIED });
  if (hidesLocalOnly(res) && (await isLocalOnlyRoom(rows[0].room_id))) return res.status(403).json({ error: LOCAL_ONLY_DENIED });
  next();
}

/** 一覧の口の SQL に足す条件。roomCol の部屋に依頼した人が入っていること ($n は呼び出し側で push) */
export function requesterRoomCondition(roomCol: string, paramIdx: number, hideLocalOnly = false): string {
  const member = `EXISTS (SELECT 1 FROM room_members rq WHERE rq.room_id = ${roomCol} AND rq.user_id = $${paramIdx})`;
  // ★ 12-18 LH: 外の AI の便 (hidesLocalOnly) では札のある部屋を外す。to_jsonb は列が無い間 (058 の前) null = 外さない
  return hideLocalOnly
    ? `${member} AND NOT COALESCE((SELECT (to_jsonb(lo) ->> 'ai_local_only')::boolean FROM rooms lo WHERE lo.id = ${roomCol}), false)`
    : member;
}

/**
 * 印 (X-Tealus-Requester) が付いた呼び出しが使ってよい口 (リファクタリングループ 45、2026-12-01 小野さん判断 B)。
 * ★ 一覧の外は 403。口ごとに絞りを足す方式は新しい口で足し忘れる (セキュリティチェックループの E でも 1 回起きた) ので、既定で閉じる。
 *   一覧は tealus-mcp の道具が呼ぶ口 (12-01 に全部数えた)。道具に新しい口を足すときは、ここに足し、その口で印による絞りも入れる
 * ★ 部屋の削除は今のまま許す (bot 1 人の部屋だけ消せる。続けるかは小野さんの返事待ち)
 * ★ 道は /api を外したもの。Express の道は大文字小文字を分けないので、小文字にして比べる
 */
const REQUESTER_ALLOWED: Array<{ method?: string; re: RegExp }> = [
  { method: 'POST', re: /^\/auth\/login\/?$/ },
  { re: /^\/bot(\/|$)/ },                                  // AI の口 (部屋の中身を読み書きする口は印で絞る。status・heartbeat・既読など bot 自身のことは絞らない)
  { re: /^\/rooms\/[^/]+\/messages(\/|$)/ },               // 投稿の口 (messages.mts で依頼した人のメンバーを見る)
  { method: 'POST', re: /^\/rooms\/?$/ },                  // 部屋の作成 (人を入れた部屋は断る、rooms.mts)
  { method: 'DELETE', re: /^\/rooms\/[^/]+\/?$/ },         // 部屋の削除 (bot 1 人の部屋だけ)
];

/** app の /api の口より前に置く。印が無ければ何もしない (人の画面・cc ブリッジ・LINE) */
export function requesterAllowlist(req: Request, res: Response, next: NextFunction): Response | void {
  if (req.get(REQUESTER_HEADER) === undefined) return next();
  const p = req.path.toLowerCase();
  if (REQUESTER_ALLOWED.some((r) => (!r.method || r.method === req.method) && r.re.test(p))) return next();
  return res.status(403).json({ error: 'AI の道具からはこの口を使えません' });
}

// ─── #673 RLS (docs/17 §3.4): 他人の行を読む・書く知らせは、人のいない仕事の口座で流す ───
function requesterIn(...args: Parameters<typeof requesterIn__inner>): ReturnType<typeof requesterIn__inner> { return runAsSystem(() => requesterIn__inner(...args)); }
