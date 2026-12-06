/** 写真・ファイルをまとめて転送する・移す (2026-12-05 小野さん判断) */
import { describe, it, expect, vi } from 'vitest';
import { runBulkForward, uniqueOldestFirst, bulkResultText, type BulkItem } from '../../src/utils/bulkForward';

const item = (messageId: string, createdAt: string, own = true): BulkItem => ({ messageId, createdAt, own });
const deps = () => ({ forward: vi.fn(async (_id: string) => ({})), remove: vi.fn(async (_id: string) => ({})) });

describe('uniqueOldestFirst', () => {
  it('★ 同じ投稿の写真 (束) は 1 回だけ。古い順に並べる', () => {
    const list = uniqueOldestFirst([item('b', '2026-12-05T02:00:00Z'), item('a', '2026-12-05T01:00:00Z'), item('b', '2026-12-05T02:00:00Z')]);
    expect(list.map((x) => x.messageId)).toEqual(['a', 'b']);
  });
});

describe('runBulkForward', () => {
  it('★ 転送: 選んだ投稿を古い順に 1 回ずつ送る。元は消さない', async () => {
    const d = deps();
    const r = await runBulkForward([item('b', '2026-12-05T02:00:00Z'), item('a', '2026-12-05T01:00:00Z')], false, d);
    expect(d.forward.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
    expect(d.remove).not.toHaveBeenCalled();
    expect(r).toMatchObject({ total: 2, forwarded: 2, removed: 0, kept: 0 });
  });

  it('★ 移す: 転送してから元を消す。1 件ずつ、転送 → 削除の順 (先にまとめて消さない)', async () => {
    const order: string[] = [];
    const r = await runBulkForward([item('a', '1'), item('b', '2')], true, {
      forward: async (id) => { order.push(`f:${id}`); }, remove: async (id) => { order.push(`r:${id}`); },
    });
    expect(order).toEqual(['f:a', 'r:a', 'f:b', 'r:b']);
    expect(r).toMatchObject({ total: 2, forwarded: 2, removed: 2, kept: 0 });
  });

  it('★ 移す: 自分の投稿でないものは、転送だけして元を残す (消す口を呼ばない)', async () => {
    const d = deps();
    const r = await runBulkForward([item('a', '1', true), item('b', '2', false)], true, d);
    expect(d.remove.mock.calls.map((c) => c[0])).toEqual(['a']);
    expect(r).toMatchObject({ total: 2, forwarded: 2, removed: 1, kept: 1 });
  });

  it('★ 転送の途中で失敗したら、そこで止める。済んだ分は取り消さず、どこまで済んだかを返す', async () => {
    const d = deps();
    d.forward.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('だめ'));
    const r = await runBulkForward([item('a', '1'), item('b', '2'), item('c', '3')], true, d);
    expect(d.forward).toHaveBeenCalledTimes(2);
    expect(d.remove.mock.calls.map((c) => c[0])).toEqual(['a']);
    expect(r).toMatchObject({ total: 3, forwarded: 1, removed: 1 });
    expect(r.error).toContain('だめ');
    expect(r.doneIds).toEqual(['a']);   // ★ 改善ループ 154: 済んだ投稿を返す (呼ぶ側が残りだけを選んだままにする)
  });

  it('★ 元を消せなかったら、そこで止める (続けると送り先にだけ増えていく)。元が残ったことを伝える', async () => {
    const d = deps();
    d.remove.mockRejectedValueOnce(new Error('消せない'));
    const r = await runBulkForward([item('a', '1'), item('b', '2')], true, d);
    expect(d.forward).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ total: 2, forwarded: 1, removed: 0, kept: 1 });
    expect(r.error).toContain('元を消せませんでした');
    expect(r.doneIds).toEqual(['a']);   // 転送は済んでいる (やり直しで二重に送らない)
  });

  it('1 件済むたびに進み具合を知らせる', async () => {
    const onProgress = vi.fn();
    await runBulkForward([item('a', '1'), item('b', '2')], false, { ...deps(), onProgress });
    expect(onProgress.mock.calls).toEqual([[1, 2], [2, 2]]);
  });
});

describe('bulkResultText', () => {
  it('全部済んだ: 転送 / 移す', () => {
    expect(bulkResultText({ total: 5, forwarded: 5, removed: 0, kept: 0 }, false, '出品')).toBe('5 件を「出品」へ転送しました。');
    expect(bulkResultText({ total: 5, forwarded: 5, removed: 5, kept: 0 }, true, '出品')).toBe('5 件を「出品」へ移しました。');
  });

  it('★ 移したが、自分の投稿でないものは元を残した', () => {
    expect(bulkResultText({ total: 5, forwarded: 5, removed: 2, kept: 3 }, true, '出品')).toContain('うち 3 件は、自分の投稿でないので元を残しています');
  });

  it('★ 途中で止まった: どこまで済んだかと理由', () => {
    const t = bulkResultText({ total: 5, forwarded: 3, removed: 3, kept: 0, error: '転送に失敗しました: だめ' }, true, '出品');
    expect(t).toContain('5 件中 3 件まで');
    expect(t).toContain('だめ');
  });
});
