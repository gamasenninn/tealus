/**
 * 設定 API (/config/*) の権限 (#458、2026-09-26)
 *
 * ★ それまで: ログインしているか (JWT の署名) しか見ておらず、一般の利用者でも全ルームの設定・全体の設定を書けた。
 *
 * ★★ 形 (利用者判断 2026-09-26): **資源の持ち主 (agent-server) が自分で判断する。**
 *   事実 (役割・ルームでの役割) は、**利用者自身の鍵で** 本体 (GET /api/auth/authz) に聞く。
 *   - 中継 (/agent-api) で確かめる案は採らない: 4000 番に直接届けば素通り / 別サーバに分けたら中継が無くなる
 *   - 利用者の鍵で聞くので、本体はその人の権限でしか答えない (ボットの強い権限を借りて「X さんは?」と聞かない)
 *   - 本体は無効化した利用者を 401 にする → 鍵の期限 (7 日) が残っていても止まる
 *   - 本体は事実だけを返す。「設定を書いてよいか」の決まりはここ 1 か所 (isAllowed)
 *
 * ★ 決め方 (本体アプリの画面の表示条件と同じ):
 *   /tts-options           ログインしていればよい (秘密を含まない選択肢)
 *   /room/:roomId/...      システム管理者 / そのルームの管理者 / DM の当人
 *   それ以外 (全体・知らない道)  システム管理者だけ (★ 足した道を黙って開けない)
 *
 * ★ 本体に聞けないときは断る (503)。結果は同じ鍵・同じルームで 10 秒覚える
 *   (ルーム設定の画面は 1 度に 4 本呼ぶ)。失敗は覚えない。
 *
 * ★ #459 (2026-09-27): 同じく署名しか見ていなかった /logs と /agent も、この表で判断する
 *   (分け方だけを classify で差し替える。判断の表 isAllowed は 1 つのまま)。
 *   /logs          管理者だけ (★ ログには全ルームの本文 = 道具の結果が入る)
 *   /agent/cancel  そのルームのメンバー (★ 止めるとボットがそのルームに「中断しました」を出す)
 *   /agent/cc-projects  社内の人 (管理者・一般) だけ (#494、ゲストには cc の宛先を見せない)
 *
 * @module lib/configAuthz
 */
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { logger } from './logger.mts';
import { errorText } from './logFormat.mts';

export type ConfigPathKind =
  | { kind: 'open' }
  | { kind: 'staff' }                    // ★ #494 社内の人 (管理者・一般) だけ。ゲストは断る
  | { kind: 'global' }
  | { kind: 'room'; roomId: string }     // そのルームの設定を変える (管理者 / DM の当人)
  | { kind: 'member'; roomId: string };  // そのルームに入っていればよい (#459)

export interface AuthzFacts {
  user_id: string;
  role: string;
  room: { id: string; type: string; member_role: string | null } | null;
}

/**
 * 本体の /api/auth/authz の応答を確かめて受け取る (改善ループ 72、#649 B-6)。形が崩れていたら null。
 * ★ 以前は `as AuthzFacts` で受けていた。判定は `room.member_role !== null` で「メンバーか」を決めるので、
 *   本体が列の名前を変えると undefined になり「メンバー」と読まれた (開く側に倒れる)
 */
export function parseAuthzFacts(v: unknown): AuthzFacts | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.user_id !== 'string' || typeof o.role !== 'string') return null;
  if (o.room === null) return { user_id: o.user_id, role: o.role, room: null };
  if (!o.room || typeof o.room !== 'object') return null;
  const r = o.room as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.type !== 'string') return null;
  if (!('member_role' in r) || (r.member_role !== null && typeof r.member_role !== 'string')) return null;
  return { user_id: o.user_id, role: o.role, room: { id: r.id, type: r.type, member_role: r.member_role as string | null } };
}

/** ★ 秘密を含まず、ログインだけでよい道 */
const OPEN_PATHS = new Set(['/tts-options']);
const ROOM_PATH = /^\/room\/([^/]+)(?:\/|$)/;

export function classifyConfigPath(p: string): ConfigPathKind {
  if (OPEN_PATHS.has(p)) return { kind: 'open' };
  const m = ROOM_PATH.exec(p);
  if (m) return { kind: 'room', roomId: decodeURIComponent(m[1]) };
  return { kind: 'global' };
}

/**
 * /config の既定の分け方 (道 + 方法)。★ 部屋の MCP 設定の書き込みはシステム管理者だけ (2026-10-23 小野さん判断)。
 *   MCP 設定には起動するコマンドを書けるので、部屋の管理者 (一般の人・機械・DM の当人) が書けると
 *   agent-server のマシンで任意のコマンドが動く。読むのは今までどおり (部屋の管理者も見られる)
 */
const ROOM_MCP_PATH = /^\/room\/[^/]+\/mcp\/?$/;
export function classifyConfigRequest(req: AuthzRequest): ConfigPathKind | null {
  if (req.method !== 'GET' && req.method !== 'HEAD' && ROOM_MCP_PATH.test(req.path)) return { kind: 'global' };
  return classifyConfigPath(req.path);
}

/** ★ 判断の表 (純関数)。ここだけが「だれが何を触ってよいか」を知っている */
export function isAllowed(kind: ConfigPathKind, f: AuthzFacts): boolean {
  if (kind.kind === 'open') return true;
  if (f.role === 'admin') return true;
  if (kind.kind === 'staff') return f.role === 'user';
  if (kind.kind === 'global') return false;
  const room = f.room;
  if (!room) return false;
  if (kind.kind === 'member') return room.member_role !== null;
  // ★ 改善ループ 160: お客様は部屋の設定・指示を読み書きしない (DM の当人でも。staff・会話モードと同じ扱い)
  if (f.role === 'guest') return false;
  if (room.member_role === 'admin') return true;
  return room.type === 'direct' && room.member_role !== null;
}

/** 分け方が見る要求の一部 (テストで Request を丸ごと作らなくてよいように) */
export type AuthzRequest = { method: string; path: string; body?: unknown };

/** ★ #459 /logs はどの道も管理者だけ */
export function classifyLogsRequest(_req: AuthzRequest): ConfigPathKind {
  return { kind: 'global' };
}

/**
 * ★ #459 /agent。null = ここでは判断しない (room_id が無い → ハンドラが 400 を返す)
 */
export function classifyAgentRequest(req: AuthzRequest): ConfigPathKind | null {
  if (req.method === 'GET' && req.path === '/identity') return { kind: 'open' };
  // ★ #494-1 cc の宛先は社内の作業用セッション。ゲストには一覧も見せない (配送は #491 で handler が止めてある)
  if (req.method === 'GET' && req.path === '/cc-projects') return { kind: 'staff' };
  if (req.method === 'POST' && req.path === '/cancel') {
    const roomId = (req.body as { room_id?: unknown } | undefined)?.room_id;
    return typeof roomId === 'string' && roomId ? { kind: 'member', roomId } : null;
  }
  return { kind: 'global' };   // ★ 足した道を黙って開けない
}

/**
 * ★ 改善ループ 13 回目: 会話モードはゲストに開けない (cc-projects の #494 と同じ考え)。
 *   会話モードの道具は AI (機械) の資格で動くので、ゲストが部屋の外の機械の操作をできてしまう。
 *   メンバーかどうかはハンドラが本体に聞く (resolveRoom)。ここは役割だけ。会話の記録 (/log) は判断しない
 */
export function classifyVoiceChatRequest(req: AuthzRequest): ConfigPathKind | null {
  if (req.path === '/log') return null;
  return { kind: 'staff' };
}

/**
 * ★ 改善ループ 14 回目: 読み上げの合成で room_id を渡すときは、その部屋のメンバーだけ
 *   (以前は所属を見ずに、その部屋の声の設定で合成していた。合成は有料)。room_id が無ければ既定の声なので判断しない
 */
export function classifyTtsRequest(req: AuthzRequest): ConfigPathKind | null {
  const roomId = (req.body as { room_id?: unknown } | undefined)?.room_id;
  if (req.method === 'POST' && req.path === '/synthesize' && typeof roomId === 'string' && roomId) return { kind: 'member', roomId };
  return null;
}

export interface ConfigAuthzOptions {
  apiUrl: string;
  /** どの種類の呼び出しか (既定は /config の分け方)。null を返すと判断せずハンドラへ渡す */
  classify?: (req: AuthzRequest) => ConfigPathKind | null;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
  /** ★ 覚えておく時間 (既定 10 秒) */
  ttlMs?: number;
}

type Lookup = { status: 'ok'; facts: AuthzFacts } | { status: 'unauthorized' };

export function createConfigAuthz({
  apiUrl, fetchImpl, now = Date.now, ttlMs = 10_000,
  classify = classifyConfigRequest,
}: ConfigAuthzOptions) {
  const cache = new Map<string, { at: number; value: Lookup }>();

  async function lookup(token: string, roomId: string | undefined): Promise<Lookup> {
    // ★ 鍵そのものは覚えない (ハッシュをキーにする)
    const key = `${crypto.createHash('sha256').update(token).digest('hex')}|${roomId ?? ''}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at <= ttlMs) return hit.value;

    const doFetch = fetchImpl || globalThis.fetch;
    const url = `${apiUrl}/api/auth/authz${roomId !== undefined ? `?room_id=${encodeURIComponent(roomId)}` : ''}`;
    const res = await doFetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) } as RequestInit);
    if (res.status === 401) {
      const value: Lookup = { status: 'unauthorized' };
      cache.set(key, { at: now(), value });
      return value;
    }
    if (!res.ok) throw new Error(`authz ${res.status}`);   // ★ 覚えない
    const facts = parseAuthzFacts(await res.json());
    if (!facts) throw new Error('authz の応答の形が崩れています');   // ★ 覚えない。呼び手は聞けなかったときと同じく断る
    const value: Lookup = { status: 'ok', facts };
    cache.set(key, { at: now(), value });
    // ★ 古いものを掃除 (鍵の数だけ増え続けないように)
    if (cache.size > 500) for (const [k, v] of cache) if (now() - v.at > ttlMs) cache.delete(k);
    return value;
  }

  return async function configAuthz(req: Request, res: Response, next: NextFunction): Promise<void> {
    const kind = classify(req);
    if (kind === null || kind.kind === 'open') return next();

    const header = req.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) { res.status(401).json({ error: '認証が必要です' }); return; }

    let got: Lookup;
    try {
      got = await lookup(token, kind.kind === 'room' || kind.kind === 'member' ? kind.roomId : undefined);
    } catch (err) {
      // ★ 聞けないときは断る (安全側)
      logger.warn(`[config-authz] 本体に権限を確かめられないため断ります: ${errorText(err)}`);
      res.status(503).json({ error: '権限を確かめられません。しばらくしてからやり直してください' });
      return;
    }
    if (got.status === 'unauthorized') { res.status(401).json({ error: 'トークンが無効です' }); return; }
    if (!isAllowed(kind, got.facts)) {
      logger.info(`[config-authz] 403 ${req.method} ${req.baseUrl ?? ''}${req.path} user=${got.facts.user_id} role=${got.facts.role}`);
      const message = kind.kind === 'staff' ? 'ゲストは使えません'
        : kind.kind === 'room' ? 'このルームの設定を変える権限がありません'
        : kind.kind === 'member' ? 'このルームに参加していません'
          : '管理者権限が必要です';
      res.status(403).json({ error: message });
      return;
    }
    next();
  };
}
