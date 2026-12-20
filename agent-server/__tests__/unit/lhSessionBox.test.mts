/**
 * ★ 12-20 小野さん「A」(docs/18 §5.4): 対話の CLI の箱の置き場を、起動のあいだ使い続ける (chatReal の sessionBox)。
 * ★ 監査 4 周目のテストの穴: lost と broken を偽の部品で試す
 */
import { sessionBox } from '../../src/lh/chatReal.mts';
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
