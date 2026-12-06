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
  // ★ 改善ループ 151: 部屋のアプリの枠の中 (docs/16 §5.2) で済みにしたときは、外側の画面にも合図する。
  //   枠は別の window なので、以前は外側のメニューの期限切れの数が、日付が変わるか読み込み直すまで減らなかった。
  //   外側が別のサイトなら触れない (例外になる) ので、そのときは何もしない
  // ★ 改善ループ 154: 1 つ上だけでなく、外側を全部たどる。マルチトークは「外側 → 部屋の枠 → 部屋のアプリの枠」の 3 段で、
  //   1 つ上 (部屋の枠) にはメニューが無く、いちばん外のメニューの数が変わらなかった
  try {
    let w: Window = window;
    for (let i = 0; i < 5 && w.parent && w.parent !== w; i++) {
      w = w.parent;
      w.dispatchEvent(new Event(TASKS_CHANGED));
    }
  } catch { /* 外側が別のサイト */ }
}
