/**
 * 周回の重なりを防ぐ (2026-12-03 見直し A-5)
 * ★ トリガー (10 秒ごと)・見張り (分ごと) は前の周が終わったかを見ずに次を始めていた。DB が詰まると周が積み重なり、
 *   人のいない仕事の接続 (最大 10) を使い切る・2 つの周が同じ「前回の発火」を読んで定型文を 2 回出すおそれがあった
 */
import { skipWhileRunning } from '../../src/utils/skipWhileRunning.mts';

describe('skipWhileRunning', () => {
  it('★ 前の周が終わっていなければ、次の周は飛ばす', async () => {
    let release!: () => void;
    const fn = jest.fn(() => Promise.resolve())
      .mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const onSkip = jest.fn();
    const run = skipWhileRunning(fn, onSkip);
    const first = run();
    await run();
    await run();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledTimes(2);
    release();
    await first;
    await run();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('★ 周が失敗しても次の周は走る (旗が残って止まりっぱなしにならない)。失敗は呼ぶ側へ返す', async () => {
    const fn = jest.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(undefined);
    const run = skipWhileRunning(fn);
    await expect(run()).rejects.toThrow('boom');
    await run();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
