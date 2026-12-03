/**
 * 最新の要求の応答だけを使う (#462、2026-12-03。画面の SearchPage と同じ決まり)
 * ★ サーバーログの画面は、検索語・日付・ページが変わるたびに取り直し、返ってきた順に入れていた。
 *   速く打つと古い検索語の応答が新しい結果を上書きしえた
 */
import { describe, it, expect } from 'vitest';
import { latestOnly } from '../src/utils/latestOnly';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('latestOnly', () => {
  it('★ 古い要求が後から返っても使わない (新しい方だけ)', async () => {
    const run = latestOnly();
    const a = deferred<string>();
    const b = deferred<string>();
    const used: string[] = [];
    const pa = run(a.promise).then((v) => { if (v.latest) used.push(v.value); });
    const pb = run(b.promise).then((v) => { if (v.latest) used.push(v.value); });
    b.resolve('新しい');
    a.resolve('古い');
    await Promise.all([pa, pb]);
    expect(used).toEqual(['新しい']);
  });

  it('1 つだけなら使う', async () => {
    const run = latestOnly();
    await expect(run(Promise.resolve(1))).resolves.toEqual({ latest: true, value: 1 });
  });

  it('古い要求の失敗は黙って捨て、最新の失敗はそのまま投げる', async () => {
    const run = latestOnly();
    const a = deferred<number>();
    const pa = run(a.promise);
    const pb = run(Promise.reject(new Error('新しい方の失敗')));
    a.reject(new Error('古い方の失敗'));
    await expect(pa).resolves.toEqual({ latest: false });
    await expect(pb).rejects.toThrow('新しい方の失敗');
  });
});
