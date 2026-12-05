import { useCallback, useRef, useState } from 'react';

/**
 * 送っている間は 2 回目を受けない (改善ループ 151)。
 *
 * ★ 「追加」「登録」「作成」を続けて 2 回押すと、同じものが 2 つできる所が何か所もあった (グループ・タスクは 149 で直した。
 *   メンバー追加・Webhook・ポータルのリンクなども同じ形)。押した瞬間に効かせるために ref で見る
 *   (state は次の描き直しまで変わらないので、同じ描き直しの中の 2 回目を通してしまう)。
 *
 * 使い方: const [busy, run] = useBusy();
 *         const submit = () => run(async () => { await api.xxx(); });
 *         <button disabled={busy}>
 * run は、走っている間に呼ばれたら何もせず undefined を返す。fn の失敗はそのまま呼ぶ側へ返す。
 */
export function useBusy(): [boolean, <T>(fn: () => Promise<T>) => Promise<T | undefined>] {
  const [busy, setBusy] = useState(false);
  const ref = useRef(false);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (ref.current) return undefined;
    ref.current = true;
    setBusy(true);
    try {
      return await fn();
    } finally {
      ref.current = false;
      setBusy(false);
    }
  }, []);
  return [busy, run];
}
