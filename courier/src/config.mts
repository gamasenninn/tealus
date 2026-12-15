/**
 * ブリッジの登録 (docs/12 §5)。置き場は配達役の機械の ~/.tealus/courier/bridges.json (repo・DB の外)。
 * ★ 形の違う行は使わない (班の名前はファイル名になる・届け先の名前はコマンドの引数になる)
 * ★ 同じ班が 2 回あれば全体を読み込まない (1 つの班に配る人は 1 人)
 * ★ 届け先は herdr (この機械) と herdr-ssh (段階 2)。便の読み方は file (この機械の queue) と http (段階 3)
 */
import fs from 'node:fs';
import path from 'node:path';
import { isValidProject } from './cursor.mts';
import { parseJsonText } from '../../shared/jsonText.mts';
import type { CourierAuth } from './authClient.mts';

/**
 * ログインの情報 (~/.tealus/courier/auth.json)。無いのは正常 (HTTP の班が無ければ要らない) なので problem を付けない。
 * ★ リファクタリングループ 16: 以前は壊れていても欄が足りなくても「無い」と同じ null で、HTTP の班を配らない理由が記録に出なかった
 */
export function loadAuth(dir: string): { auth: CourierAuth | null; problem?: string } {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, 'auth.json'), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { auth: null } : { auth: null, problem: `auth.json を読めません (${code ?? '不明'})` };
  }
  let v: Partial<CourierAuth>;
  try {
    v = (parseJsonText(text) ?? {}) as Partial<CourierAuth>;
  } catch {
    return { auth: null, problem: 'auth.json を読めません (JSON の形)' };
  }
  const missing = (['api_url', 'login_id', 'password'] as const).filter((k) => !v[k]);
  if (missing.length) return { auth: null, problem: `auth.json に ${missing.join('・')} がありません` };
  return { auth: v as CourierAuth };
}

/** dryRun: 打たずに記録だけ。★ 既定は true。本当に配るのは bridges.json に dry_run: false (真偽値) と書いた班だけ */
export interface BridgeConfig {
  project: string; adapter: 'herdr' | 'herdr-ssh'; agent: string; dryRun: boolean;
  /** 便の読み方。file = この機械の cc-queue (段階 1・2)。http = agent-server から取り寄せる (段階 3、docs/12 §14) */
  queue: 'file' | 'http';
  /** herdr-ssh だけ (docs/12 §13): 相手の PC・ユーザ・相手の herdr の場所 */
  host?: string; user?: string; herdr?: string;
}

const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ADAPTERS = new Set(['herdr', 'herdr-ssh']);
const QUEUES = new Set(['file', 'http']);
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
/** ユーザ名は漢字もありうる (バックアップ機)。空白・引用符・シェルの記号は不可 */
const USER_RE = /^[^\s"'`;&|<>%^]{1,64}$/u;
/** 相手の herdr の場所 (Windows の道)。引用符・% ・改行は不可 */
const REMOTE_PATH_RE = /^[^"%\r\n]{1,260}$/;

export type LoadResult =
  | { ok: true; bridges: BridgeConfig[]; skipped: string[] }
  | { ok: false; reason: string };

export function loadBridges(dir: string): LoadResult {
  let raw: unknown;
  try {
    raw = parseJsonText(fs.readFileSync(path.join(dir, 'bridges.json'), 'utf8'));
  } catch (err) {
    return { ok: false, reason: `bridges.json を読めません (${(err as NodeJS.ErrnoException).code ?? 'JSON の形'})` };
  }
  if (!Array.isArray(raw)) return { ok: false, reason: 'bridges.json は配列で書いてください' };
  const bridges: BridgeConfig[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const [i, v] of raw.entries()) {
    const o = (v ?? {}) as Record<string, unknown>;
    const project = typeof o.project === 'string' ? o.project : '';
    if (seen.has(project)) return { ok: false, reason: `同じ班が 2 回あります: ${project} (1 つの班に配る人は 1 人)` };
    seen.add(project);
    if (o.enabled === false) continue;
    if (!isValidProject(project)) { skipped.push(`${i} 行目: 班の名前の形が違います`); continue; }
    if (typeof o.adapter !== 'string' || !ADAPTERS.has(o.adapter)) { skipped.push(`${i} 行目 (${project}): 届け先の種類が使えません`); continue; }
    if (typeof o.agent !== 'string' || !AGENT_RE.test(o.agent)) { skipped.push(`${i} 行目 (${project}): 届け先の名前の形が違います`); continue; }
    const queue = o.queue === undefined ? 'file' : o.queue;
    if (typeof queue !== 'string' || !QUEUES.has(queue)) { skipped.push(`${i} 行目 (${project}): 便の読み方 (queue) が使えません`); continue; }
    const q = queue as 'file' | 'http';
    if (o.adapter === 'herdr-ssh') {
      if (typeof o.host !== 'string' || !HOST_RE.test(o.host)) { skipped.push(`${i} 行目 (${project}): 相手の PC の名前の形が違います`); continue; }
      if (typeof o.user !== 'string' || !USER_RE.test(o.user)) { skipped.push(`${i} 行目 (${project}): 相手のユーザ名の形が違います`); continue; }
      if (typeof o.herdr !== 'string' || !REMOTE_PATH_RE.test(o.herdr)) { skipped.push(`${i} 行目 (${project}): 相手の herdr の場所の形が違います`); continue; }
      bridges.push({ project, adapter: 'herdr-ssh', agent: o.agent, dryRun: o.dry_run !== false, queue: q, host: o.host, user: o.user, herdr: o.herdr });
      continue;
    }
    bridges.push({ project, adapter: 'herdr', agent: o.agent, dryRun: o.dry_run !== false, queue: q });
  }
  return { ok: true, bridges, skipped };
}
