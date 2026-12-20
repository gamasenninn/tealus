/**
 * ★ 12-20 小野さん「A」(docs/18 §5.4): 対話の CLI の箱の置き場を、起動のあいだ使い続ける (chatReal の sessionBox)。
 * ★ 監査 4 周目のテストの穴: lost と broken を偽の部品で試す
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionBox, writeDebugFile } from '../../src/lh/chatReal.mts';
import type { Workspace } from '../../src/lh/shellBox.mts';

function fakeShell(keep: 'idle' | 'kept' | 'renewed' | 'lost' = 'kept') {
  const made: Workspace[] = [];
  const closed: string[] = [];
  let n = 0;
  const shell = {
    newWorkspace: () => { const w = { id: `w${++n}`, volume: `lh-work-${n}`, holder: `h${n}`, dir: `/d${n}`, opened: false } as Workspace; made.push(w); return w; },
    keepWorkspace: async () => keep,
    closeWorkspace: async (w: Workspace) => { closed.push(w.id); return true; },
  };
  return { shell: shell as unknown as Parameters<typeof sessionBox>[0], made, closed };
}

describe('sessionBox', () => {
  it('最初の問いで置き場を作り、続く問いでは同じ置き場を使う。reset で消す', async () => {
    const f = fakeShell('kept');
    const s = sessionBox(f.shell);
    expect(s.current()).toBeNull();
    expect(await s.box.begin()).toBeNull();
    const first = s.current();
    expect(await s.box.begin()).toBeNull();
    expect(s.current()).toBe(first);
    await s.box.reset();
    expect(f.closed).toEqual(['w1']);
    expect(s.current()).toBeNull();
  });

  it('★ lost (番の箱が終わっていた) なら消して新しい置き場にし、一言返す', async () => {
    const f = fakeShell('lost');
    const s = sessionBox(f.shell);
    await s.box.begin();
    const note = await s.box.begin();
    expect(note).toMatch(/空に戻りました/);
    expect(f.closed).toEqual(['w1']);
    expect(s.current()!.id).toBe('w2');
  });

  it('★ broken (箱を止められなかった) なら消さずに手放し、延ばさずに新しい置き場で続ける', async () => {
    const f = fakeShell('kept');
    let kept = 0;
    (f.shell as unknown as { keepWorkspace: () => Promise<string> }).keepWorkspace = async () => { kept++; return 'kept'; };
    const s = sessionBox(f.shell);
    await s.box.begin();
    s.current()!.broken = true;
    const note = await s.box.begin();
    expect(note).toMatch(/新しい箱/);
    expect(f.closed).toEqual([]);   // 消さない (まだ書いている箱がいるかもしれない)
    expect(kept).toBe(0);           // 延ばさない (番の箱は 30 分で終わらせる)
    expect(s.current()!.id).toBe('w2');
    s.current()!.broken = true;
    await s.box.reset();
    expect(f.closed).toEqual([]);
  });
});

describe('★ 12-21 writeDebugFile (/debug 3 の会話のファイル)', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lh-debug-'));

  it('日本時間の日時の名前で書く・同じ秒なら -2・前のファイルは上書きしない', () => {
    const d = dir();
    const at = new Date('2026-12-20T18:40:05Z');
    const a = writeDebugFile('一つ目', d, () => true, at);
    const b = writeDebugFile('二つ目', d, () => true, at);
    expect(path.basename(a)).toBe('20261221-034005.md');
    expect(path.basename(b)).toBe('20261221-034005-2.md');
    expect(fs.readFileSync(a, 'utf8')).toBe('一つ目');
  });

  it('フォルダを本人だけにできなければ書かずに投げる', () => {
    const d = path.join(dir(), 'debug');
    expect(() => writeDebugFile('中身', d, () => false)).toThrow(/本人だけにできない/);
    expect(fs.readdirSync(d)).toEqual([]);
  });
});

describe('★ 12-21 writeDebugFile: 7 日より古い会話のファイルは、書くついでに消す (監査 20 周目の 4)', () => {
  it('この形の名前で 7 日より古い物だけ消す (ほかのファイル・新しい物は残す)', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-debug-'));
    const now = new Date('2026-12-21T00:00:00Z');
    const old = path.join(d, '20261210-120000.md');
    const recent = path.join(d, '20261218-120000.md');
    const other = path.join(d, 'memo.md');
    for (const f of [old, recent, other]) fs.writeFileSync(f, 'x');
    const t = (days: number) => new Date(now.getTime() - days * 24 * 3600_000);
    fs.utimesSync(old, t(8), t(8));
    fs.utimesSync(recent, t(3), t(3));
    fs.utimesSync(other, t(30), t(30));
    writeDebugFile('新しい', d, () => true, now);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });
});
