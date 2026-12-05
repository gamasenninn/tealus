/**
 * 周回の重なりを防ぐ (2026-12-03 見直し A-5)
 * ★ トリガー (10 秒ごと)・見張り (分ごと) は前の周が終わったかを見ずに次を始めていた。DB が詰まると周が積み重なり、
 *   人のいない仕事の接続 (最大 10) を使い切る・2 つの周が同じ「前回の発火」を読んで定型文を 2 回出すおそれがあった
 */
import { skipWhileRunning, skipNotice } from '../../src/utils/skipWhileRunning.mts';

describe('飛ばし続けたら warn (改善ループ 149)', () => {
  it('★ onSkip には続けて飛ばした回数が渡り、周が終わったら 0 に戻る', async () => {
    let release!: () => void;
    const fn = jest.fn(() => Promise.resolve()).mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const streaks: number[] = [];
    const run = skipWhileRunning(fn, (n) => streaks.push(n));
    const first = run();
    await run(); await run(); await run();
    release(); await first;
    await run();                      // 走る (飛ばさない)
    let release2!: () => void;
    fn.mockImplementationOnce(() => new Promise<void>((r) => { release2 = r; }));
    const second = run();
    await run();
    release2(); await second;
    expect(streaks).toEqual([1, 2, 3, 1]);
  });

  it('★ ふだんは debug、続けて決めた回数になったら warn (その後も同じ回数ごと)。固まった周が記録の既定 (info) で見える', () => {
    const log = { debug: jest.fn(), warn: jest.fn() };
    const notice = skipNotice('watchdogs', 3, '5 分', log);
    for (let n = 1; n <= 7; n++) notice(n);
    expect(log.warn).toHaveBeenCalledTimes(2);          // 3 回目と 6 回目
    expect(log.debug).toHaveBeenCalledTimes(5);
    expect(String(log.warn.mock.calls[0][0])).toContain('続けて 3 回');
    expect(String(log.warn.mock.calls[0][0])).toContain('[watchdogs]');
  });
});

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
