/**
 * コマンドのログインの合札 (docs/11 §5.6、2026-12-20)。
 * 本人が画面で押すと出る、60 秒・使い切りの合札。人の ID と PKCE の challenge に結びつけて本体のメモリに置く
 * (本体は 1 台 1 プロセス。再起動で消えても、もう一度ログインすればよい)。
 * ★ 合札・verifier は記録に書かない (呼ぶ側も)
 */
import crypto from 'node:crypto';
import { b64url } from '../utils/b64url.mts';

export const CLI_CODE_TTL_MS = 60_000;
const MAX_CODES = 1_000;

export const CLI_PORT_MIN = 1024;
export const CLI_PORT_MAX = 65535;
export const CLI_STATE_RE = /^[0-9a-f]{32}$/;
/** base64url(sha256) = 43 字 (= の詰め物なし) */
export const CLI_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 の verifier の字と長さ */
export const CLI_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
export const CLI_CODE_RE = /^[A-Za-z0-9_-]{43}$/;

interface Entry { userId: string; challenge: string; exp: number; authAt: number }
const codes = new Map<string, Entry>();


export function isCliPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= CLI_PORT_MIN && v <= CLI_PORT_MAX;
}

/** 合札を出す。溢れたら古い物から捨てる (Map は入れた順)。authAt = 押した人の鍵の「最初のログイン」(秒)。鍵に替えるとき引き継ぐ (30 日の上限を延ばさない) */
export function issueCliCode(userId: string, challenge: string, authAt: number, now: number = Date.now()): string {
  for (const [k, e] of codes) if (e.exp <= now) codes.delete(k);
  while (codes.size >= MAX_CODES) {
    const oldest = codes.keys().next().value;
    if (oldest === undefined) break;
    codes.delete(oldest);
  }
  const code = b64url(crypto.randomBytes(32));
  codes.set(code, { userId, challenge, exp: now + CLI_CODE_TTL_MS, authAt });
  return code;
}

/**
 * 合札を取り出して**その場で消す** (合わなくても消す = 使い回しも当て推量の続きもできない)。
 * 期限切れ・verifier が challenge に合わないときは null
 */
export function takeCliCode(code: string, verifier: string, now: number = Date.now()): { userId: string; authAt: number } | null {
  const e = codes.get(code);
  if (!e) return null;
  codes.delete(code);
  if (e.exp <= now) return null;
  const got = Buffer.from(b64url(crypto.createHash('sha256').update(verifier).digest()));
  const want = Buffer.from(e.challenge);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  return { userId: e.userId, authAt: e.authAt };
}

/** テスト用 */
export function resetCliLoginCodes(): void { codes.clear(); }
