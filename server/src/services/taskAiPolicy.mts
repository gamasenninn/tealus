/**
 * AI がタスクに触れてよい範囲 (docs/16 §4.2・§4.3・§7.1)。
 *
 * ★ 状態 (済み)・保留・共有は本人が決める。AI はひとこと (note) で勧めるだけ。
 * ★ リファクタリングループ 1 (11-30): 以前は bot の POST と PATCH に条件が散っていて、
 *   「部屋を変える・外す」で共有が別の部屋へ移る・外れる道を塞ぎ忘れていた。ここ 1 か所で決める。
 */
export const AI_NO_STATUS = 'AI は状態を変えられません。済んだと思ったら ai_suggests_done: true を付けてください (済みにするのは本人)';
export const AI_NO_SHARE = 'AI は共有の印を付けたり外したりできません (何を共有するかは本人が決めます)。共有したほうがよさそうなら、ひとこと (note) に書いてください';
export const AI_NO_HOLD = 'AI は保留に入れたり出したりできません (保留にするかは本人が決めます)。保留にしたほうがよさそうなら、ひとこと (note) に書いてください';
export const AI_NO_MOVE_SHARED = '共有中のタスクの部屋は AI では変えられません (部屋を変えると共有する相手が変わります。本人が決めます)';

export interface TaskStateForAi { section: string; shared: boolean; room_id: string | null }

/**
 * 断る理由 (無ければ null)。cur は今のタスク (足すとき・見つからないときは null)。
 * ★ 足すときの status は口の側で黙って捨てる (足すときは open から)。ここに渡すのはその後の本文
 */
export function aiRefusal(body: Record<string, unknown>, cur: TaskStateForAi | null): string | null {
  if (body.status !== undefined) return AI_NO_STATUS;
  if (body.shared !== undefined) return AI_NO_SHARE;
  if (body.section === 'held') return AI_NO_HOLD;
  if (!cur) return null;
  if (body.section !== undefined && cur.section === 'held') return AI_NO_HOLD;
  // ID の大文字・小文字は同じ部屋 (isUuid は大文字も通す。DB は小文字で返す)
  const roomAfter = typeof body.room_id === 'string' && body.room_id !== '' ? body.room_id.toLowerCase() : body.room_id || null;
  if (body.room_id !== undefined && cur.shared && roomAfter !== (cur.room_id ? cur.room_id.toLowerCase() : null)) return AI_NO_MOVE_SHARED;
  return null;
}

/** 今の状態を見ないと決められない本文か (PATCH で getTask を 1 回余分に引くかどうか) */
export const aiNeedsCurrent = (body: Record<string, unknown>): boolean =>
  body.section !== undefined || body.room_id !== undefined;
