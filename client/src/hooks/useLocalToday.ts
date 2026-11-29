/**
 * 改善ループ 141: 「今日」(端末の暦の日付) を、日付が変わったら・画面が戻ったら新しくする。
 * ★ 開きっぱなしで 0 時を越すと、期限の印 (今日まで → 期限切れ) と期限切れの数が前の日のままだった
 */
import { useEffect, useState } from 'react';
import { localToday } from '../utils/taskDue';

const CHECK_MS = 60 * 1000;

export function useLocalToday(): string {
  const [today, setToday] = useState(localToday);
  useEffect(() => {
    const check = () => setToday((prev) => { const t = localToday(); return t === prev ? prev : t; });
    const id = setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', check); };
  }, []);
  return today;
}

/** タスクを足した・直した・済みにした、の合図。上のメニューの期限切れの数が引き直す */
export const TASKS_CHANGED = 'tasks:changed';
export function notifyTasksChanged(): void {
  window.dispatchEvent(new Event(TASKS_CHANGED));
}
