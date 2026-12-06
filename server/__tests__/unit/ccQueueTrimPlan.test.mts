/**
 * 受け箱 (cc-queue) の古い便を、手で流して片付ける道具の「どの行を消すか」(2026-12-06、小野さん判断: 自動にはしない)
 *
 * ★ 受け箱は班を起こす仕組みの急所。消してよいのは「古い」「その班がもう読み終えた」「新しい N 件に入らない」が全部そろった行だけ。
 *   読み終えた位置が分からない受け箱は 1 行も消さない
 */
import { planTrim, trimFile } from '../../src/services/cc/ccQueueTrimPlan.mts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const line = (id: string, day: string) => JSON.stringify({ id, room_id: 'r', content: `便 ${id}`, created_at: `${day}T00:00:00.000Z` });
const NOW = Date.parse('2026-12-06T00:00:00Z');
const opts = (over: Partial<Parameters<typeof planTrim>[1]> = {}) => ({ now: NOW, days: 90, keepNewest: 2, watermarkId: 'e', ...over });

describe('planTrim: 受け箱のどの行を消すか', () => {
  const lines = [line('a', '2026-05-01'), line('b', '2026-06-01'), line('c', '2026-08-01'), line('d', '2026-10-01'), line('e', '2026-11-01'), line('f', '2026-12-01')];

  it('★★ 90 日より前で、読み終えた位置より前の行だけ消す', () => {
    const p = planTrim(lines, opts());
    expect(p.drop.map((l) => JSON.parse(l).id)).toEqual(['a', 'b', 'c']);
    expect(p.keep.map((l) => JSON.parse(l).id)).toEqual(['d', 'e', 'f']);
    expect(p.reason).toBeNull();
  });

  it('★★ 読み終えた位置の行そのものと、その後ろは、古くても消さない', () => {
    const p = planTrim(lines, opts({ watermarkId: 'b' }));
    expect(p.drop.map((l) => JSON.parse(l).id)).toEqual(['a']);
  });

  it('★★ 読み終えた位置が分からない (印が無い) 受け箱は 1 行も消さない', () => {
    const p = planTrim(lines, opts({ watermarkId: null }));
    expect(p.drop).toEqual([]);
    expect(p.keep).toEqual(lines);
    expect(p.reason).toBe('読み終えた位置の印が無い');
  });

  it('★★ 読み終えた位置の便が受け箱に見つからないときも 1 行も消さない', () => {
    const p = planTrim(lines, opts({ watermarkId: 'zzz' }));
    expect(p.drop).toEqual([]);
    expect(p.reason).toBe('読み終えた位置の便が受け箱に無い');
  });

  it('★ 新しい N 件は、古くても残す', () => {
    const old = [line('a', '2026-05-01'), line('b', '2026-05-02'), line('c', '2026-05-03')];
    const p = planTrim(old, opts({ watermarkId: 'c', keepNewest: 2 }));
    expect(p.drop.map((l) => JSON.parse(l).id)).toEqual(['a']);
  });

  it('★ 読めない行・日付の無い行は消さない (何か分からないものは残す側)', () => {
    const odd = [line('a', '2026-05-01'), '{こわれた行', JSON.stringify({ id: 'x' }), line('d', '2026-10-01'), line('e', '2026-11-01'), line('f', '2026-12-01')];
    const p = planTrim(odd, opts());
    expect(p.drop.map((l) => JSON.parse(l).id)).toEqual(['a']);
    expect(p.keep).toHaveLength(5);
  });

  it('★ 行の順は変えない・消す行が無ければ keep は元と同じ', () => {
    const p = planTrim(lines, opts({ days: 9999 }));
    expect(p.keep).toEqual(lines);
    expect(p.drop).toEqual([]);
  });
});

describe('trimFile: 置き換えのあいだに足された便を落とさない', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trim-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('★★ 残す行だけのファイルに置き換わる', () => {
    const f = path.join(dir, 'x.jsonl');
    fs.writeFileSync(f, [line('a', '2026-05-01'), line('b', '2026-11-01'), line('c', '2026-12-01')].join('\n') + '\n');
    const r = trimFile(f, opts({ watermarkId: 'b', keepNewest: 1 }));
    expect(r.dropped).toBe(1);
    expect(fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['b', 'c']);
    expect(fs.existsSync(`${f}.trim-tmp`)).toBe(false);
  });

  it('★★ 読んだあと・置き換える前に本体が 1 行足しても、その行は残る', () => {
    const f = path.join(dir, 'x.jsonl');
    fs.writeFileSync(f, [line('a', '2026-05-01'), line('b', '2026-11-01'), line('c', '2026-12-01')].join('\n') + '\n');
    const r = trimFile(f, opts({ watermarkId: 'b', keepNewest: 1 }), { afterRead: () => fs.appendFileSync(f, line('late', '2026-12-06') + '\n') });
    expect(r.dropped).toBe(1);
    expect(fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['b', 'c', 'late']);
  });

  it('★ 消す行が無ければファイルに触らない', () => {
    const f = path.join(dir, 'x.jsonl');
    fs.writeFileSync(f, line('c', '2026-12-01') + '\n');
    const before = fs.statSync(f).mtimeMs;
    const r = trimFile(f, opts({ watermarkId: 'c' }));
    expect(r.dropped).toBe(0);
    expect(fs.statSync(f).mtimeMs).toBe(before);
  });
});
