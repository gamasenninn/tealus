/**
 * 包みをまたいで写しで持っている部品を突き合わせる (リファクタリングループ 32、12-01)
 *
 * ★ 包みをまたぐ import は CI の越境ガードで落ちるので、本体・agent-server・配達役は同じ中身を写しで持つ。
 *   BOM の外し方 (jsonText)・便の id の形・班の名前の形は「両方直す」がコメント頼みだった。
 *   ★ 2026-12-02 に agent-server の古い cc の受け付けを消したので、cc の部品 (ccAddress・ccWriter・ccSubscribers・受け箱の口) の写しは無くなった
 *   ★ 11-30 に本体の cc-aliases だけ BOM を読めるようにし、agent-server の写しは読めないまま残った (リファクタリングループ 16)
 */
import fs from 'node:fs';
import path from 'node:path';

const repo = path.join(import.meta.dirname, '..', '..', '..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8').replace(/\r\n/g, '\n');
/** コメントの行と空行を除いた中身 (説明は包みごとに違ってよい) */
const code = (src: string) => src.split('\n').filter((l) => l.trim() !== '' && !/^\s*(\/\/|\/\*\*?|\*)/.test(l)).join('\n');

describe('写しの突き合わせ', () => {
  it('★ Android の「付近のデバイス」の案内 (#686): 画面 (client) と通話の画面 (rtc-server) で同じ中身 (改善ループ 158)', () => {
    // rtc-server は Docker で rtc-server/ だけを写して束ねるので、client のソースを import すると束ねられない
    const client = code(read('client/src/services/localNetworkHint.ts'));
    const rtc = code(read('rtc-server/src/localNetworkHint.ts'));
    expect(client.length).toBeGreaterThan(200);   // 空振りで「両方空 = 一致」にしない
    expect(rtc).toBe(client);
  });

  it('★ jsonText (BOM の外し方): agent-server と配達役は同じ中身・本体の jsonConfig と同じ式', () => {
    const agent = code(read('agent-server/src/lib/jsonText.mts'));
    const courier = code(read('courier/src/jsonText.mts'));
    expect(courier).toBe(agent);
    const server = read('server/src/utils/jsonConfig.mts');
    for (const line of agent.split('\n')) expect(server).toContain(line);
  });

  it('便の id の形 (docs/12 §4.1): 配達役と本体の約束のテストで同じ', () => {
    const pick = (p: string) => read(p).match(/const QUEUE_ID_RE = (\/[^\n]+\/);/)?.[1];
    const courier = pick('courier/src/queue.mts');
    expect(courier).toBeDefined();
    expect(pick('server/__tests__/integration/ccIntake.test.mts')).toBe(courier);
  });

  it('★ 班の名前の形 (@cc-{班}): 本体と配達役で同じ', () => {
    const pick = (p: string) => {
      const m = [...read(p).matchAll(/const PROJECT(?:_NAME)?_RE = (\/[^\n]+\/);/g)].map((x) => x[1]);
      expect([p, m.length]).toEqual([p, 1]);   // 空振りで「全部 0 件 = 一致」にしない
      return m[0];
    };
    const all = ['server/src/routes/ccQueue.mts', 'courier/src/cursor.mts'].map(pick);
    expect(new Set(all).size).toBe(1);
  });

  it('★ 「since の後ろ」は同じ id の最初の一致から数える: 本体 (backlogSince) と配達役 (newSince) で同じ (構造レビュー 1 回目の 4)', () => {
    // 最後の一致で探すと、編集で 2 回載った便の「間の便」を黙って飛ばす。片方だけ戻すとここで落ちる
    const server = code(read('server/src/routes/ccQueue.mts'));
    const courier = code(read('courier/src/queue.mts'));
    expect(server).toContain('events.findIndex((e) => e.id === since)');
    expect(courier).toContain('ids.indexOf(cursor)');
    expect(server).not.toContain('findLastIndex');
    expect(courier).not.toContain('lastIndexOf(cursor)');
  });

  it('★ AI へ渡す便の添付 (media) の形: 送る側 (本体 webhookMessage) と受ける側 (agent-server の型) で同じ項目 (構造レビュー 1 回目の 6)', () => {
    // 受ける側だけ file_path を当てにし、file_size を知らなかった。送る側は file_path を載せない (置き場の道は AI に渡さない)
    const mediaFields = (p: string) => {
      const block = read(p).match(/export interface WebhookMessage \{([\s\S]*?)\n\}/)?.[1] ?? '';
      const inner = block.match(/media\?: Array<\{ ([^}]*) \}>/)?.[1];
      expect([p, inner === undefined]).toEqual([p, false]);   // 空振りで「どちらも無い = 一致」にしない
      return inner!.split(';').map((f) => f.trim().match(/^(\w+)\??:/)?.[1]).filter(Boolean).sort();
    };
    expect(mediaFields('agent-server/src/types.mts')).toEqual(mediaFields('server/src/services/webhookMessage.mts'));
  });
});
