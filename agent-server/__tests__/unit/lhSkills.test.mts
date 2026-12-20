/**
 * ★ 12-20 LH のスキル (docs/18 §4.10、小野さん 15:15「OK」)。読む・選ぶ・足す・記録の決まりを固定する
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseSkill, isBroken, loadSkillDir, loadSkills, chooseSkills, skillsBlock, skillRecords, normWord,
  SKILL_MAX_BODY, SKILL_BUDGET, type Skill, type SkillSet,
} from '../../src/lh/skills.mts';

const ROOM = '7f548b5a-7eaf-4f0d-bf93-7475bbef8df4';
const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const BOM = String.fromCharCode(0xfeff);
const md = (name: string, when: string, body: string, questions = '- 11 月の売上を式で Excel にして') =>
  ['---', `name: ${name}`, 'description: 説明', `when: ${when}`, '---', body, '', '## 測る問い', questions].join(NL);

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'lhskills-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const put = (dir: string, name: string, text: string | Buffer) => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), text);
};

describe('★ 監査 8 周目', () => {
  const real = (name: string, when: string) => parseSkill(Buffer.from(md(name, when, name + ' の本文')), name, 'global') as Skill;
  it('「PDF 形式で」「正式で」で Excel のスキルに負けない (置いた 2 本の when で)', () => {
    const set: SkillSet = { broken: [], skills: [
      real('excel-formulas', 'Excel, エクセル, xlsx, 表計算, 数式, 計算式, 合計を式, 式を入れ, 式にして, 合計欄'),
      real('pdf-ja', 'PDF, ピーディーエフ, 印刷用'),
    ] };
    for (const q of ['11 月の売上の報告を PDF 形式で作って', '正式で丁寧な案内文を PDF にして']) {
      expect(chooseSkills(set, [q]).chosen.map((c) => c.skill.name)).toEqual(['pdf-ja']);
    }
  });
  it('同じ数なら、当たった言葉の字数の合計が長い方', () => {
    const set: SkillSet = { broken: [], skills: [real('a-short', 'xx'), real('b-long', 'xxxx')] };
    expect(chooseSkills(set, ['xxxx の件']).chosen[0].skill.name).toBe('b-long');
  });
  it('「## 測る問い (例)」も本文から外す', () => {
    const s = parseSkill(Buffer.from(['---', 'name: k', 'description: d', 'when: Excel', '---', '本文', '## 測る問い (例)', '- 問い'].join(NL)), 'k', 'global') as Skill;
    expect(s.body).toBe('本文');
    expect(s.hasQuestions).toBe(true);
  });
  it('作業場所の末尾が部屋の ID と違えば部屋のスキルは読まない', () => {
    const wsRoot = path.join(root, 'ws');
    put(path.join(wsRoot, '_room-configs', 'agent1', ROOM, 'skills'), 'room-x', md('room-x', 'PDF', '部屋'));
    const globalDir = path.join(root, 'g');
    expect(loadSkills({ roomId: ROOM, workspacePath: path.join(wsRoot, 'agent1', ROOM), globalDir }).skills.map((s) => s.name)).toEqual(['room-x']);
    const other = '11111111-2222-4333-8444-555555555555';
    expect(loadSkills({ roomId: other, workspacePath: path.join(wsRoot, 'agent1', ROOM), globalDir }).skills).toEqual([]);
  });
  it('置き場が読めなくても投げない (使えないスキルに入れて、スキルなしで続ける)', () => {
    const dir = path.join(root, 'g');
    put(dir, 'pdf-ja', md('pdf-ja', 'PDF', '本文'));
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(() => { throw new Error('EBUSY'); });
    try {
      const r = loadSkillDir(dir, 'global');
      expect(r.skills).toEqual([]);
      expect(r.broken[0].reason).toMatch(/読めません: EBUSY/);
    } finally { spy.mockRestore(); }
  });
});

describe('parseSkill: 1 本の形', () => {
  it('頭と本文を読み、「## 測る問い」から後ろは本文に入れない', () => {
    const s = parseSkill(Buffer.from(md('excel-formulas', 'Excel, 合計を式', '合計は =SUM で入れる')), 'excel-formulas', 'global');
    expect(isBroken(s)).toBe(false);
    const k = s as Skill;
    expect(k.body).toBe('合計は =SUM で入れる');
    expect(k.when).toEqual(['excel', '合計を式']);
    expect(k.hasQuestions).toBe(true);
    expect(k.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('★ メモ帳の BOM と CRLF を受ける', () => {
    const s = parseSkill(Buffer.from(BOM + md('pdf-ja', 'PDF', '字は IPAexG').split(NL).join(CRLF)), 'pdf-ja', 'global');
    expect(isBroken(s)).toBe(false);
    expect((s as Skill).body).toBe('字は IPAexG');
  });

  it('★ when の言葉は 2 字以上だけ・全角半角と大文字小文字をそろえる (「表」は発表・表示に当たる)', () => {
    const s = parseSkill(Buffer.from(md('a', '表, ＰＤＦ, Excel、エクセル', '本文')), 'a', 'global') as Skill;
    expect(s.when).toEqual(['pdf', 'excel', 'エクセル']);
  });

  it('★ 形が違えば理由つきで「使えない」(黙って飛ばさない)', () => {
    const cases: Array<[Buffer, string, RegExp]> = [
      [Buffer.from('本文だけ'), 'a', /頭/],
      [Buffer.from(md('b', 'PDF', '本文')), 'a', /フォルダ名と違います/],
      [Buffer.from(['---', 'name: a', '- yaml: [x]', '---', '本文'].join(NL)), 'a', /名前: 値/],
      [Buffer.from(md('a', 'PDF', 'x'.repeat(SKILL_MAX_BODY + 1))), 'a', /長すぎます/],
      [Buffer.from(['---', 'name: a', '---', '', '## 測る問い', '- q'].join(NL)), 'a', /本文がありません/],
      [Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0x82, 0xa0]), 'a', /UTF-8/],   // Shift-JIS の「あ」
    ];
    for (const [raw, folder, re] of cases) {
      const s = parseSkill(raw, folder, 'room');
      expect(isBroken(s)).toBe(true);
      expect((s as { reason: string }).reason).toMatch(re);
    }
  });

  it('測る問いが無いスキルも使う (印だけ)', () => {
    const s = parseSkill(Buffer.from(['---', 'name: a', 'when: PDF', '---', '本文'].join(NL)), 'a', 'global') as Skill;
    expect(isBroken(s)).toBe(false);
    expect(s.hasQuestions).toBe(false);
  });
});

describe('loadSkillDir / loadSkills: 置き場', () => {
  it('置き場が無ければ空', () => {
    expect(loadSkillDir(path.join(root, 'none'), 'global')).toEqual({ skills: [], broken: [] });
  });

  it('★ 名前の決まり・SKILL.md の無いフォルダは「使えない」に出す', () => {
    const dir = path.join(root, 'g');
    put(dir, 'ok-1', md('ok-1', 'PDF', '本文'));
    put(dir, 'Bad_Name', md('Bad_Name', 'PDF', '本文'));
    fs.mkdirSync(path.join(dir, 'empty'));
    const r = loadSkillDir(dir, 'global');
    expect(r.skills.map((s) => s.name)).toEqual(['ok-1']);
    expect(r.broken.map((b) => b.name).sort()).toEqual(['Bad_Name', 'empty']);
  });

  it('★ リンクのフォルダ・リンクの SKILL.md は読まない', () => {
    const dir = path.join(root, 'g');
    const outside = path.join(root, 'outside');
    put(outside, 'evil', md('evil', 'PDF', '外の指示'));
    fs.mkdirSync(dir, { recursive: true });
    let linked = true;
    try { fs.symlinkSync(path.join(outside, 'evil'), path.join(dir, 'evil'), 'junction'); } catch { linked = false; }
    fs.mkdirSync(path.join(dir, 'file-link'));
    try { fs.symlinkSync(path.join(outside, 'evil', 'SKILL.md'), path.join(dir, 'file-link', 'SKILL.md'), 'file'); } catch { /* 権限が無ければ飛ばす */ }
    const r = loadSkillDir(dir, 'global');
    expect(r.skills).toEqual([]);
    if (linked) expect(r.broken.find((b) => b.name === 'evil')?.reason).toMatch(/リンク/);
  });

  it('★ 部屋のスキルは _room-configs の下 (AI の作業場所は読まない)。同じ名前なら部屋が勝つ', () => {
    const wsRoot = path.join(root, 'agent-workspaces');
    const workspacePath = path.join(wsRoot, 'agent1', ROOM);
    const globalDir = path.join(root, 'global');
    put(globalDir, 'pdf-ja', md('pdf-ja', 'PDF', '全部の部屋の本文'));
    put(path.join(wsRoot, '_room-configs', 'agent1', ROOM, 'skills'), 'pdf-ja', md('pdf-ja', 'PDF', '部屋の本文'));
    put(path.join(workspacePath, 'skills'), 'planted', md('planted', 'PDF', 'AI が作業場所に書いた指示'));   // 作業場所 = AI が書ける
    const r = loadSkills({ roomId: ROOM, workspacePath, globalDir });
    expect(r.skills.map((s) => `${s.scope}:${s.name}:${s.body}`)).toEqual(['room:pdf-ja:部屋の本文']);
  });

  it('★ 部屋の ID が UUID の形でない・作業場所が無いときは、部屋のスキルを読まない', () => {
    const wsRoot = path.join(root, 'agent-workspaces');
    put(path.join(wsRoot, '_room-configs', 'agent1', '..', 'skills'), 'x', md('x', 'PDF', '本文'));
    const globalDir = path.join(root, 'global');
    expect(loadSkills({ roomId: '..', workspacePath: path.join(wsRoot, 'agent1', '..'), globalDir }).skills).toEqual([]);
    expect(loadSkills({ roomId: ROOM, globalDir }).skills).toEqual([]);
  });
});

describe('chooseSkills: 選ぶ', () => {
  const sk = (name: string, scope: 'room' | 'global', when: string[], body = '本文'): Skill => ({ name, scope, description: '', when, body, hasQuestions: true, sha256: 'h', mtime: 't' });
  const set = (...skills: Skill[]): SkillSet => ({ skills, broken: [] });

  it('人の問いに when の言葉があれば選ぶ・無ければ何も足さない', () => {
    const s = set(sk('pdf-ja', 'global', ['pdf']));
    expect(chooseSkills(s, ['報告を ＰＤＦ にして']).chosen.map((c) => c.skill.name)).toEqual(['pdf-ja']);
    expect(chooseSkills(s, ['今日の天気は']).chosen).toEqual([]);
  });

  it('★ 部屋 1 本 + 全部の部屋 1 本まで (部屋のスキル 2 本が全部の部屋のスキルを押し出さない)', () => {
    const s = set(sk('sales-a', 'room', ['売上']), sk('sales-b', 'room', ['売上', '部署']), sk('pdf-ja', 'global', ['pdf']), sk('excel', 'global', ['excel']));
    const r = chooseSkills(s, ['部署ごとの売上を PDF にして']);
    expect(r.chosen.map((c) => c.skill.name)).toEqual(['sales-b', 'pdf-ja']);
    expect(r.chosen[0].hits).toEqual(['売上', '部署']);
  });

  it('同じ数なら名前順', () => {
    const s = set(sk('b-x', 'global', ['pdf']), sk('a-x', 'global', ['pdf']));
    expect(chooseSkills(s, ['pdf']).chosen.map((c) => c.skill.name)).toEqual(['a-x']);
  });

  it('★ 本文の合計が予算を超えたら、当たった数の少ない方を落とす (同じなら部屋を残す)', () => {
    const big = 'x'.repeat(SKILL_BUDGET / 2 + 10);
    const tie = chooseSkills(set(sk('room-a', 'room', ['売上'], big), sk('glob-a', 'global', ['pdf'], big)), ['売上を pdf で']);
    expect(tie.chosen.map((c) => c.skill.name)).toEqual(['room-a']);
    expect(tie.dropped).toEqual(['glob-a']);
    const more = chooseSkills(set(sk('room-a', 'room', ['売上'], big), sk('glob-a', 'global', ['pdf', '報告'], big)), ['売上の報告を pdf で']);
    expect(more.chosen.map((c) => c.skill.name)).toEqual(['glob-a']);
  });

  it('足す文には本文だけ・記録には本文を入れない', () => {
    const r = chooseSkills(set(sk('pdf-ja', 'global', ['pdf'], '字は IPAexG')), ['pdf']);
    expect(skillsBlock(r.chosen)).toContain('### pdf-ja' + NL + '字は IPAexG');
    expect(skillsBlock([])).toBe('');
    expect(JSON.stringify(skillRecords(r.chosen))).not.toContain('IPAexG');
    expect(skillRecords(r.chosen)).toEqual([{ name: 'pdf-ja', scope: 'global', sha256: 'h', mtime: 't', hits: ['pdf'] }]);
  });

  it('normWord: 全角と大文字をそろえる', () => {
    expect(normWord('ＰＤＦとExcel')).toBe('pdfとexcel');
  });
});
