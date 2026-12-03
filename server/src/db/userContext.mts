/**
 * #673 RLS (docs/17 §3.2〜§3.4): 「今の利用者」を要求の間だけ持ち回る。
 * DB の接続 (db/pool.mts) がこれを読み、接続を借りるたびに app.current_user_id に載せる。
 * ★ 利用者を載せる所は 3 つだけ: REST の authenticate と、socket のイベントの入口と、LINE の webhook (署名を確かめた後、LINE Bridge の口座として。12-03)
 * ★ 「要求の中」の印は REST の一番前 (app.mts) で付ける。印があるのに利用者が無いまま DB を使ったら pool が記録する (§3.3)
 * ★ runAsSystem: 確かめを済ませたあとの本体自身の仕事 (他人の行を読む・書く知らせ) を、人のいない仕事の口座で流す (§3.4 の表に限る)
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type Ctx = { userId?: string; inRequest: boolean; system?: boolean };
const store = new AsyncLocalStorage<Ctx>();

export function runAsUser<T>(userId: string, fn: () => T): T {
  return store.run({ userId, inRequest: true }, fn);
}

/** 要求の入口で付ける印 (まだ利用者は分からない) */
export function runInRequest<T>(fn: () => T): T {
  return store.run({ inRequest: true }, fn);
}

/** 人のいない仕事の口座で流す (docs/17 §3.4 の表に載っている所だけで使う) */
export function runAsSystem<T>(fn: () => T): T {
  return store.run({ inRequest: false, system: true }, fn);
}

export function currentUserId(): string | undefined {
  const s = store.getStore();
  return s?.system ? undefined : s?.userId;
}

/** 要求の中なのに利用者が無い (= 素通りに倒れる) か */
export function isUnaccountedNoUser(): boolean {
  const s = store.getStore();
  return !!s && s.inRequest && !s.userId && !s.system;
}
