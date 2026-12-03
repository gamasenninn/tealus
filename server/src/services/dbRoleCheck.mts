/**
 * 起動時に DB の口座の権限を確かめる (2026-12-03 見直し A-2、docs/17 §3.1)
 * ★ RLS_CONTEXT=1 なのに本体用の口座が素通り (superuser か BYPASSRLS) だと、RLS は全部効かず、何も落ちない。
 *   人のいない仕事の口座が素通りできないと、トリガー・文字起こしが黙って 0 行になる。どちらも起動の記録に error で出す (起動は止めない)
 */
import { readDbRoles, type RoleFlags } from '../db/pool.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

const passes = (f: NonNullable<RoleFlags>) => f.rolsuper || f.rolbypassrls;

export function judgeDbRoles(r: { app: RoleFlags; system: RoleFlags }): string[] {
  const out: string[] = [];
  if (!r.app) out.push('本体用の口座 (DB_USER) の権限を確かめられません (つながらない・口座が無い)');
  else if (passes(r.app)) out.push('本体用の口座 (DB_USER) が RLS を素通りできます。RLS が効いていません (docs/17 §3.1 の口座に分けてください)');
  if (!r.system) out.push('人のいない仕事の口座 (DB_SYSTEM_USER) の権限を確かめられません (つながらない・パスワード違い・口座が無い)');
  else if (!passes(r.system)) out.push('人のいない仕事の口座 (DB_SYSTEM_USER) が RLS を素通りできません。トリガー・文字起こし・通知が 0 行になります (BYPASSRLS が要ります)');
  return out;
}

/** 起動時に 1 回。RLS_CONTEXT=1 でなければ何もしない */
export async function checkDbRoles(): Promise<void> {
  if (!readDbRoles) return;
  try {
    const problems = judgeDbRoles(await readDbRoles());
    for (const p of problems) logger.error(`[db-roles] ${p}`);
    if (problems.length === 0) logger.info('[db-roles] 口座の権限は RLS の決まりどおりです');
  } catch (err) {
    logger.warn(`[db-roles] 確かめをスキップ: ${errorText(err)}`);
  }
}
