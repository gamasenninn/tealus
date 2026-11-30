import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 出して N 秒後に消す知らせ (入力欄のエラー・「送れていました」など)。
 *
 * ★ リファクタリングループ 22 (12-01): MessageInput は 5 か所で setState + setTimeout を書いていて、前のタイマーを消していなかった。
 *   先に出たエラー (8 秒) のタイマーが、あとから出た別のエラー (5 秒) を早く消した。画面を離れてもタイマーが残った。
 *   ここでは出すたびに前のタイマーを止め、画面を離れたら止める。離れたあとに終わった送信の失敗などで呼ばれても、新しいタイマーは立てない。
 *
 * @returns [今の文, show(文, 消すまでのミリ秒)]。空の文を渡すとすぐ消す
 */
export function useTransientMessage(): [string, (text: string, ms?: number) => void] {
  const [text, setText] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  const clear = useCallback(() => {
    if (timer.current !== null) { clearTimeout(timer.current); timer.current = null; }
  }, []);

  const show = useCallback((next: string, ms = 5000) => {
    if (!mounted.current) return;
    clear();
    setText(next);
    if (next) timer.current = setTimeout(() => { timer.current = null; setText(''); }, ms);
  }, [clear]);

  useEffect(() => {
    mounted.current = true;   // StrictMode の仮の unmount のあとに戻す
    return () => { mounted.current = false; clear(); };
  }, [clear]);

  return [text, show];
}
