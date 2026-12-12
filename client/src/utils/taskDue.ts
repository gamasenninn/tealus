/**
 * タスクの期限 (docs/16 §5・§8-6、#661 タスク 33)。期限は日付だけ ('YYYY-MM-DD'、本体が字のまま返す)
 * ★ 「今日」はこの端末の暦の日付 (日本で使う前提 = 日本の日付)。toISOString() は UTC なので使わない
 *   (日本の 0〜9 時に前の日になる)
 * ★ 期限切れ = 今日より前・まだ済んでいない。今日まで = 今日・まだ済んでいない
 * ★ 保留 (区分 held、11-28) には出さない・数えない。時間稼ぎのために置いたものを急かさない (docs/16 §5)
 */
import type { Task } from '../types';
import { localDateKey } from './format';

type DueLike = Pick<Task, 'due_date' | 'status'> & { section?: Task['section'] };
export type DueState = 'overdue' | 'today' | null;

export function localToday(now: Date = new Date()): string {
  return localDateKey(now);   // 写しを utils/format に (リファクタリングループ 8)
}

/** 'YYYY-MM-DD' どうしは字の順 = 日付の順 */
export function dueState(t: DueLike, today: string): DueState {
  if (!t.due_date || t.status === 'done' || t.section === 'held') return null;
  if (t.due_date < today) return 'overdue';
  if (t.due_date === today) return 'today';
  return null;
}

/** ★ 改善ループ 161: 今年 (today の年) でなければ年を付ける。年をまたぐと「〆1/5」が前の年か次の年か分からなかった */
export function dueLabel(due: string, today: string = localToday()): string {
  const [y, m, d] = due.split('-');
  const year = y !== today.slice(0, 4) ? `${y}/` : '';
  return `〆${year}${Number(m)}/${Number(d)}`;
}

/** 作った日・済んだ日・保留の日 (端末の暦)。★ 改善ループ 161: 今年でなければ年を付ける */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const year = d.getFullYear() !== now.getFullYear() ? `${d.getFullYear()}/` : '';
  return `${year}${d.getMonth() + 1}/${d.getDate()}`;
}

export function countOverdue(tasks: DueLike[], today: string): number {
  return tasks.filter((t) => dueState(t, today) === 'overdue').length;
}
