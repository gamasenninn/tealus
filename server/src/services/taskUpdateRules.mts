/**
 * タスクを直すときに一緒に変わる欄の決まり (docs/16 §4.2・§4.3・§7.1)。DB を引かない純関数。
 *
 * ★ リファクタリングループ 14 (11-30): 以前は taskRepo.updateTask の中で、SQL の $n の組み立てと混ざっていた
 *   (済みの時刻と人・AI の印を下ろす・保留の時刻・部屋を外したら共有も外す)。テストの無い分かれ道が 4 つあった。
 *   入力の検証 (checkFields・部屋の確かめ) は済んだ前提で呼ぶ
 */
export const EDITABLE = ['title', 'note', 'section', 'status', 'room_id', 'source_message_ids', 'sort_order', 'ai_suggests_done', 'due_date', 'shared'] as const;

export interface CurrentTask { status: string; section: string; room_id: string | null; shared: boolean }

/** 列と値 (cast は SQL の型の付け足し)。raw は値の要らない式 (now() / NULL) */
export interface TaskUpdate {
  values: Array<{ col: string; value: unknown; cast?: string }>;
  raw: string[];
}

export function deriveTaskUpdate(cur: CurrentTask, patch: Record<string, unknown>, actorId: string): TaskUpdate {
  const values: TaskUpdate['values'] = [];
  const raw: string[] = [];
  // ★ 部屋なしでは共有を残さない (§7.1 の 1)。部屋を外した・部屋が消えて (外部キーで NULL) 印だけ残ったものに部屋を付けたとき
  //   (リファクタリングループ 1)。印を明示したときはそちら (部屋なしで true は検証で 400 にしてある)
  const roomAfter = patch.room_id !== undefined ? patch.room_id : cur.room_id;
  const p = ((!roomAfter || !cur.room_id) && cur.shared && patch.shared === undefined) ? { ...patch, shared: false } : patch;

  for (const k of EDITABLE) {
    if (p[k] === undefined) continue;
    if (k === 'title') values.push({ col: k, value: (p[k] as string).trim() });
    else if (k === 'source_message_ids') values.push({ col: k, value: [...new Set(p[k] as string[])], cast: '::uuid[]' });
    else if (k === 'due_date') values.push({ col: k, value: p[k], cast: '::date' });
    else values.push({ col: k, value: p[k] });
  }
  // 済みにしたら時刻と人を入れ、AI の印を下ろす (同じ直しで印を渡していればそれを使う)。済みから戻したら消す
  if (p.status === 'done' && cur.status !== 'done') {
    values.push({ col: 'done_by', value: actorId });
    raw.push('done_at = now()');
    if (p.ai_suggests_done === undefined) values.push({ col: 'ai_suggests_done', value: false });
  } else if (p.status !== undefined && p.status !== 'done' && cur.status === 'done') {
    raw.push('done_at = NULL', 'done_by = NULL');
  }
  // 保留に入れたら時刻を入れ、出したら消す (保留のまま直しても時刻は変えない)
  if (p.section === 'held' && cur.section !== 'held') raw.push('held_at = now()');
  else if (p.section !== undefined && p.section !== 'held' && cur.section === 'held') raw.push('held_at = NULL');
  return { values, raw };
}
