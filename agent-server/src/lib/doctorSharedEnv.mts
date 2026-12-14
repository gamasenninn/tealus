/**
 * 同じ値を 2 つの .env から読んでいるものの突き合わせ — 構造の見直し 16 (2026-12-14)
 *
 * ★ 本体 (server/.env) と agent-server (agent-server/.env) が同じ値を別々に読んでいる。食い違っても起動は通り、
 *   壊れ方が静かで遠い所に出る:
 *   - JWT_SECRET: 違うと agent-server の設定の画面・中継で本体の口座の鍵が通らない (rtc-server は server/.env を読む)
 *   - LOCAL_TTL_PATH: 本体が辞書を書く所と agent-server が読む所がずれ、文字起こしの語が古いまま
 *   - CC_QUEUE_DIR: 受け付けは 12-02 から本体だけ。agent-server/.env に残っていても効かず、警告も出ない (upgrade-guide)
 * ★ 値は出さない (doctor の約束 4)。一致・食い違い・片方だけ、だけを言う
 * ★ 配達役 (courier) は .env を読まない (起動する側で渡す) ので、ここでは突き合わせられない
 */
import type { DoctorEnv, Finding } from './doctor.mts';

type Pair = { key: string; why: string; fix: string; mode: 'same' | 'server-owns' };

const PAIRS: Pair[] = [
  { key: 'JWT_SECRET', mode: 'same', why: '違うと agent-server が本体の口座の鍵を通さない', fix: 'server/.env と agent-server/.env の JWT_SECRET を同じ値にする' },
  { key: 'LOCAL_TTL_PATH', mode: 'same', why: '本体が辞書を書く所と agent-server が読む所がずれる', fix: '両方に同じ値を書くか、両方から消す (既定は server/config/)' },
  { key: 'CC_QUEUE_DIR', mode: 'server-owns', why: '受け付けは本体だけ (12-02〜)。agent-server/.env の値は効かない', fix: '使う値を server/.env に書き、agent-server/.env からは消す' },
];

export function judgeSharedEnv(agentEnv: DoctorEnv, serverEnv: DoctorEnv | null): Finding[] {
  if (!serverEnv) {
    return [{ id: 'shared-env', level: 'info', detail: 'server/.env を読めないので、agent-server/.env との突き合わせはしていません', fix: '同じ機械で本体を動かしているなら server/.env の場所を確かめる' }];
  }
  const out: Finding[] = [];
  for (const p of PAIRS) {
    const a = agentEnv[p.key] || undefined;
    const s = serverEnv[p.key] || undefined;
    if (p.mode === 'same' && a !== s) {
      const how = !a || !s ? `${!a ? 'agent-server/.env' : 'server/.env'} にだけ無い` : '値が違う';
      out.push({ id: `shared-env-${p.key}`, level: 'warn', detail: `${p.key} が server/.env と agent-server/.env で揃っていません (${how})。${p.why}`, fix: p.fix });
    }
    if (p.mode === 'server-owns' && a && a !== s) {
      out.push({ id: `shared-env-${p.key}`, level: 'warn', detail: `${p.key} が agent-server/.env にあり、server/.env と違います。${p.why}`, fix: p.fix });
    }
  }
  if (out.length === 0) {
    out.push({ id: 'shared-env', level: 'info', detail: `2 つの .env で同じはずの値は揃っています (${PAIRS.map((p) => p.key).join('・')})`, fix: '片方を変えたら、もう片方も同じに変える' });
  }
  return out;
}
