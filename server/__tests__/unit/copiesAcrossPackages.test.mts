/**
 * 包みをまたいで写しで持っている部品を突き合わせる (リファクタリングループ 32、12-01)
 *
 * ★ 包みをまたぐ import は CI の越境ガードで落ちるので、本体・agent-server・配達役は同じ中身を写しで持つ。
 *   ccAddress (ccAddressSameInBothPackages) と受け箱の口 (agent-server の ccQueueCopiesMatch) には突き合わせがあったが、
 *   受け箱の札 (ccWriter)・受け手の登録 (ccSubscribers)・BOM の外し方 (jsonText)・班の名前の形は「両方直す」がコメント頼みだった。
 *   ★ 11-30 に本体の cc-aliases だけ BOM を読めるようにし、agent-server の写しは読めないまま残った (リファクタリングループ 16)
 */
import fs from 'node:fs';
import path from 'node:path';

const repo = path.join(import.meta.dirname, '..', '..', '..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8').replace(/\r\n/g, '\n');
/** コメントの行と空行を除いた中身 (説明は包みごとに違ってよい) */
const code = (src: string) => src.split('\n').filter((l) => l.trim() !== '' && !/^\s*(\/\/|\/\*\*?|\*)/.test(l)).join('\n');

describe('写しの突き合わせ', () => {
  it('★ ccWriter (受け箱の持ち主の札): 違ってよいのは役の既定の名前 (server / agent-server) だけ', () => {
    const server = code(read('server/src/services/cc/ccWriter.mts'));
    const agent = code(read('agent-server/src/webhook/ccWriter.mts'));
    const role = (x: string) => x.replace(/deps\.role \?\? '(?:server|agent-server)'/g, "deps.role ?? '<role>'");
    expect(role(agent)).toBe(role(server));
  });

  it('★ ccSubscribers (受け手の登録): 違ってよいのは logger と errorText の import の道だけ', () => {
    const norm = (s: string) => code(s)
      .replace(/^import \{ logger \} from '[^']+';$/m, "import { logger } from '<logger>';")
      .replace(/^import \{ errorText \} from '[^']+';$/m, "import { errorText } from '<logFormat>';");   // リファクタリングループ 44
    expect(norm(read('agent-server/src/webhook/ccSubscribers.mts'))).toBe(norm(read('server/src/services/cc/ccSubscribers.mts')));
  });

  it('★ jsonText (BOM の外し方): agent-server と配達役は同じ中身・本体の jsonConfig と同じ式', () => {
    const agent = code(read('agent-server/src/lib/jsonText.mts'));
    const courier = code(read('courier/src/jsonText.mts'));
    expect(courier).toBe(agent);
    const server = read('server/src/utils/jsonConfig.mts');
    for (const line of agent.split('\n')) expect(server).toContain(line);
  });

  it('便の id の形 (docs/12 §4.1): 配達役と agent-server の約束のテストで同じ', () => {
    const pick = (p: string) => read(p).match(/const QUEUE_ID_RE = (\/[^\n]+\/);/)?.[1];
    const courier = pick('courier/src/queue.mts');
    expect(courier).toBeDefined();
    expect(pick('agent-server/__tests__/unit/ccQueueLineContract.test.mts')).toBe(courier);
  });

  it('★ 班の名前の形 (@cc-{班}): 本体・agent-server (2 か所)・配達役で同じ', () => {
    const pick = (p: string) => {
      const m = [...read(p).matchAll(/const PROJECT(?:_NAME)?_RE = (\/[^\n]+\/);/g)].map((x) => x[1]);
      expect([p, m.length]).toEqual([p, 1]);   // 空振りで「全部 0 件 = 一致」にしない
      return m[0];
    };
    const all = ['server/src/routes/ccQueue.mts', 'agent-server/src/routes/ccQueue.mts', 'agent-server/src/routes/agent.mts', 'courier/src/cursor.mts'].map(pick);
    expect(new Set(all).size).toBe(1);
  });
});
