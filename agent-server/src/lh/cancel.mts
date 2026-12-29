/**
 * ★ 12-30 #701 の 5 (docs/18 §4.7 の「止める」): 止めるボタンで LH の便を止める合図の部品。
 * 合図は processLightLH が lightRegistry に登録する AbortController。ループ・モデルの口・シェルの箱がこれを見る
 */

/** 止めるボタンで止められた (時間切れ・失敗とは分ける。止めた知らせは /agent/cancel が出すので、便は何も出さない) */
export class LhCancelledError extends Error {
  constructor(message = '止めるボタンで止められました') {
    super(message);
    this.name = 'LhCancelledError';
  }
}

/** 合図が立っていたら投げる */
export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new LhCancelledError();
}

/** 合図が立ったら待たずに LhCancelledError で返す (元の約束は放っておく。片づけは呼んだ側の finally) */
export function raceCancel<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new LhCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { p.catch(() => {}); reject(new LhCancelledError()); };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
