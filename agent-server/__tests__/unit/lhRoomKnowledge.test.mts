/**
 * ★ 12-30 #701 の 5 (全体監査 2026-12-29「本番に出た LH が、部屋の指示…を読まない」、docs/18 §4.11)。
 * LH_LOCAL_ROOM_KNOWLEDGE=1 のとき、v2 と同じ部屋の指示・記憶・語彙を、LH の前置きの後ろに v2 と同じ並びで足す。
 * 小さいモデルの枠を食わないよう、1 つずつ字数に上限。OFF なら今までどおり organon だけ
 */
import { lhKnowledge, LH_KNOWLEDGE_LIMITS, type KnowledgeLoaders } from '../../src/lh/roomKnowledge.mts';
import { partsFor } from '../../src/lib/promptKnowledge.mts';

function loaders(over: Partial<KnowledgeLoaders> = {}, seen: string[] = []): KnowledgeLoaders {
  return {
    roomPrompt: (ws) => { seen.push(`room:${ws}`); return '部屋の決まり'; },
    memory: (ws) => { seen.push(`memory:${ws}`); return '覚えていること'; },
    organon: () => { seen.push('organon'); return '\n\n## organon\n手引き'; },
    vocab: () => { seen.push('vocab'); return '\n\n## 業務語彙の正規化\n- 正 ← 別'; },
    ...over,
  };
}
const ON = { LH_LOCAL_ROOM_KNOWLEDGE: '1' } as NodeJS.ProcessEnv;

describe('lhKnowledge', () => {
  it('OFF (既定) なら organon だけ。部屋の指示・記憶・語彙は読みもしない', () => {
    const seen: string[] = [];
    const r = lhKnowledge({ env: {}, workspacePath: '/w', knowledge: true, dbKnowledge: true, load: loaders({}, seen) });
    expect(r.text).toBe('\n\n## organon\n手引き');
    expect(seen).toEqual(['organon']);
    expect(r.route).toBe('lhLocal');
  });

  it('ON なら 4 つを v2 と同じ並び (部屋の指示 → 記憶 → organon → 語彙)・同じ見出しで足す', () => {
    const r = lhKnowledge({ env: ON, workspacePath: '/w', knowledge: true, dbKnowledge: true, load: loaders() });
    expect(r.route).toBe('lhLocalRoom');
    expect(r.text).toBe('\n\n## ルーム固有の指示\n部屋の決まり\n\n## 記憶\n覚えていること\n\n## organon\n手引き\n\n## 業務語彙の正規化\n- 正 ← 別');
    expect(r.parts.map((p) => p.name)).toEqual(['roomPrompt', 'memory', 'organon', 'vocab']);
    expect(r.parts.every((p) => !p.cut)).toBe(true);
  });

  it('読む条件は v2 と同じ: organon は社内 DB の話のときだけ・語彙は言葉の表が要る依頼のときだけ', () => {
    const seen: string[] = [];
    const r = lhKnowledge({ env: ON, workspacePath: '/w', knowledge: false, dbKnowledge: false, load: loaders({}, seen) });
    expect(r.text).not.toContain('organon');
    expect(r.text).not.toContain('業務語彙');
    expect(seen).toEqual(['room:/w', 'memory:/w']);
  });

  it('上限で切り、切ったことを書き添える (部屋の指示 3,000 字・記憶 2,000 字・語彙 3,000 字)', () => {
    expect(LH_KNOWLEDGE_LIMITS).toEqual({ roomPrompt: 3000, memory: 2000, vocab: 3000 });
    const r = lhKnowledge({
      env: ON, workspacePath: '/w', knowledge: true, dbKnowledge: false,
      load: loaders({ roomPrompt: () => 'あ'.repeat(5000), memory: () => 'い'.repeat(2000), vocab: () => 'う'.repeat(3500) }),
    });
    expect(r.text).toContain(`## ルーム固有の指示\n${'あ'.repeat(3000)}\n(長いので 3000 字で切りました。全体は 5000 字)`);
    expect(r.text).not.toContain('あ'.repeat(3001));
    expect(r.text).toContain(`## 記憶\n${'い'.repeat(2000)}`);
    expect(r.text).not.toContain('2000 字で切りました');
    expect(r.text).toContain('(長いので 3000 字で切りました。全体は 3500 字)');
    expect(r.parts).toEqual([
      { name: 'roomPrompt', chars: 5000, cut: true },
      { name: 'memory', chars: 2000, cut: false },
      { name: 'vocab', chars: 3500, cut: true },
    ]);
  });

  it('部屋の指示が無い部屋 (null・空白だけ)・記憶が空でも落ちず、その節を出さない', () => {
    const r = lhKnowledge({ env: ON, workspacePath: '/w', knowledge: true, dbKnowledge: true, load: loaders({ roomPrompt: () => null, memory: () => '  \n' }) });
    expect(r.text).not.toContain('ルーム固有の指示');
    expect(r.text).not.toContain('## 記憶');
    expect(r.text).toContain('## organon');
  });

  it('読むのが投げても便は止めない (その節を出さない)', () => {
    const r = lhKnowledge({ env: ON, workspacePath: '/w', knowledge: true, dbKnowledge: true, load: loaders({ roomPrompt: () => { throw new Error('EACCES'); } }) });
    expect(r.text).not.toContain('ルーム固有の指示');
    expect(r.text).toContain('## 記憶');
  });

  it('作業場所が分からない便は、部屋の指示も記憶も読まない', () => {
    const seen: string[] = [];
    const r = lhKnowledge({ env: ON, knowledge: true, dbKnowledge: true, load: loaders({}, seen) });
    expect(seen).toEqual(['organon', 'vocab']);
    expect(r.text).not.toContain('ルーム固有の指示');
  });
});

describe('振り分けの表 (promptKnowledge)', () => {
  it('lhLocalRoom は部屋の指示・記憶・organon・語彙 (Light の指示文は使わない)', () => {
    expect(partsFor('lhLocalRoom')).toEqual(['roomPrompt', 'memory', 'organon', 'vocab']);
    expect(partsFor('lhLocal')).toEqual(['organon']);
  });
});
