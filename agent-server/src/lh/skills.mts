/**
 * ★ 12-20 LH のスキル (docs/18 §4.10、小野さん 15:03「この方法でいこう」・15:15「OK」)。
 *
 * やり方をプログラムでなくファイル (1 本 1 フォルダの SKILL.md) に書き、**ハーネスが選んで** ③ に足す。
 * - 置き場: 全部の部屋 `~/.tealus/local-harness/skills/<名前>/SKILL.md`・その部屋だけ `_room-configs/<AI>/<部屋>/skills/<名前>/SKILL.md`
 *   ★ 部屋のスキルを AI の作業場所に置かない (10-27 の G-1 と同じ穴。監査 6 周目)
 * - 選ぶ: 人が書いた問いの言葉に when の言葉が入っていたら。部屋 1 本 + 全部の部屋 1 本・本文は合わせて 4,000 字まで
 * - 読むのは依頼のたび (覚えておかない)。リンクは 3 段とも読まない。部屋の ID は UUID の形だけ
 * - 記録には名前・sha256・更新時刻・当たった言葉だけ (本文は写さない)
 * ★ 書くのは人。AI がスキルを書く・直す道は作らない (§9 の 11)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { harnessRoot } from './shellBox.mts';
import { roomConfigDir } from '../lib/roomConfigPaths.mts';

/** 本文 1 本の上限 (字) */
export const SKILL_MAX_BODY = 4_000;
/** ③ に足す本文の合計の上限 (字、本文だけ) */
export const SKILL_BUDGET = 4_000;
/** 読む本数の上限 (1 つの置き場ごと) */
export const SKILL_MAX_COUNT = 30;
/** when の言葉の最短 (「表」は「発表・表示・代表」に当たる) */
export const SKILL_MIN_WORD = 2;
/** 頭の BOM (メモ帳が付ける)。見えない字を直に書かず、字の番号で作る */
const BOM_RE = new RegExp('^' + String.fromCharCode(0xfeff));
const NAME_RE = /^[a-z0-9-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** ③ に足さない節 (モデルが例の問いに答え始めないように) */
/** ★ 監査 8 周目: 「## 測る問い (例)」のように後ろに何か付いても切る */
const QUESTIONS_HEAD = /^##\s*測る問い.*$/m;

export type SkillScope = 'room' | 'global';
export interface Skill { name: string; scope: SkillScope; description: string; when: string[]; body: string; hasQuestions: boolean; sha256: string; mtime: string }
export interface BrokenSkill { name: string; scope: SkillScope; reason: string }
export interface SkillSet { skills: Skill[]; broken: BrokenSkill[] }
export interface ChosenSkill { skill: Skill; hits: string[] }
/** 記録に残す形 (本文は入れない) */
export interface SkillRecord { name: string; scope: SkillScope; sha256: string; mtime: string; hits: string[] }

/** 比べる前にそろえる (全角・半角と大文字・小文字) */
export function normWord(s: string): string { return s.normalize('NFKC').toLowerCase(); }

/** SKILL.md を読む。形が違えば理由を返す (黙って飛ばさない) */
export function parseSkill(raw: Buffer, folder: string, scope: SkillScope, mtime = ''): Skill | BrokenSkill {
  const bad = (reason: string): BrokenSkill => ({ name: folder, scope, reason });
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { return bad('UTF-8 で読めません'); }
  text = text.replace(BOM_RE, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return bad('頭 (--- で挟んだ所) がありません');
  const head: Record<string, string> = Object.create(null);
  for (const line of m[1].split('\n')) {
    if (!line.trim()) continue;
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) return bad(`頭の行の形が違います (「名前: 値」だけ): ${line.slice(0, 40)}`);
    head[kv[1].toLowerCase()] = kv[2].trim();
  }
  if (head.name !== folder) return bad(`name (${head.name ?? '無し'}) がフォルダ名と違います`);
  const q = QUESTIONS_HEAD.exec(m[2]);
  const body = (q ? m[2].slice(0, q.index) : m[2]).trim();
  if (!body) return bad('本文がありません');
  if (body.length > SKILL_MAX_BODY) return bad(`本文が長すぎます (${body.length} 字、${SKILL_MAX_BODY} 字まで)`);
  const when = (head.when ?? '').split(/[,、，]/).map((w) => normWord(w.trim())).filter((w) => w.length >= SKILL_MIN_WORD);
  return {
    name: folder, scope, description: head.description ?? '', when, body,
    hasQuestions: !!q && /\S/.test(m[2].slice(q.index + q[0].length)),
    sha256: crypto.createHash('sha256').update(raw).digest('hex'), mtime,
  };
}
export function isBroken(s: Skill | BrokenSkill): s is BrokenSkill { return 'reason' in s; }

/** リンク (シンボリックリンク・ジャンクション) でないふつうのフォルダ・ファイルか */
function plain(p: string, kind: 'dir' | 'file'): fs.Stats | null {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return null;
    return (kind === 'dir' ? st.isDirectory() : st.isFile()) ? st : null;
  } catch { return null; }
}

/** 1 つの置き場からスキルを読む (無ければ空) */
export function loadSkillDir(dir: string, scope: SkillScope): SkillSet {
  // ★ 監査 8 周目 任意: 読めない (権限・ほかが掴んでいる) ときは「使えない」に入れて、スキルなしで続ける (スキルは助け)
  try { return loadSkillDirOrThrow(dir, scope); } catch (err) {
    return { skills: [], broken: [{ name: '(置き場)', scope, reason: `読めません: ${err instanceof Error ? err.message : String(err)}` }] };
  }
}
function loadSkillDirOrThrow(dir: string, scope: SkillScope): SkillSet {
  const out: SkillSet = { skills: [], broken: [] };
  if (!plain(dir, 'dir')) {
    if (fs.existsSync(dir)) out.broken.push({ name: '(置き場)', scope, reason: 'スキルの置き場がリンクかフォルダでないので読みません' });
    return out;
  }
  const names = fs.readdirSync(dir).sort();
  for (const name of names) {
    const p = path.join(dir, name);
    if (!NAME_RE.test(name)) { if (plain(p, 'dir')) out.broken.push({ name, scope, reason: '名前は英小文字・数字・- だけです' }); continue; }
    if (!plain(p, 'dir')) { out.broken.push({ name, scope, reason: 'リンクかフォルダでないので読みません' }); continue; }
    const f = path.join(p, 'SKILL.md');
    const st = plain(f, 'file');
    if (!st) { out.broken.push({ name, scope, reason: fs.existsSync(f) ? 'SKILL.md がリンクなので読みません' : 'SKILL.md がありません' }); continue; }
    if (out.skills.length >= SKILL_MAX_COUNT) { out.broken.push({ name, scope, reason: `置き場ごとに ${SKILL_MAX_COUNT} 本までです` }); continue; }
    if (st.size > SKILL_MAX_BODY * 4 + 4_096) { out.broken.push({ name, scope, reason: 'ファイルが大きすぎます' }); continue; }
    const s = parseSkill(fs.readFileSync(f), name, scope, st.mtime.toISOString());
    if (isBroken(s)) out.broken.push(s); else out.skills.push(s);
  }
  return out;
}

/** 全部の部屋の置き場 */
export function globalSkillDir(home?: string): string { return path.join(harnessRoot(home), 'skills'); }

/**
 * この部屋で使えるスキル。部屋の ID が UUID の形でない・作業場所が無いときは、部屋のスキルを読まない。
 * 同じ名前なら部屋のスキルが勝つ
 */
export function loadSkills(o: { roomId?: string; workspacePath?: string; home?: string; globalDir?: string }): SkillSet {
  const g = loadSkillDir(o.globalDir ?? globalSkillDir(o.home), 'global');
  // ★ 監査 8 周目 任意: 作業場所の末尾が部屋の ID と同じときだけ (取り違えに強く)
  const r: SkillSet = o.roomId && UUID_RE.test(o.roomId) && o.workspacePath && path.basename(o.workspacePath).toLowerCase() === o.roomId.toLowerCase()
    ? loadSkillDir(path.join(roomConfigDir(o.workspacePath), 'skills'), 'room')
    : { skills: [], broken: [] };
  const roomNames = new Set(r.skills.map((s) => s.name));
  return { skills: [...r.skills, ...g.skills.filter((s) => !roomNames.has(s.name))], broken: [...r.broken, ...g.broken] };
}

/** 問いに当たった when の言葉 */
function hitsOf(skill: Skill, text: string): string[] { return skill.when.filter((w) => text.includes(w)); }

/**
 * 選ぶ: 人が書いた問いに when の言葉が入っていたら。部屋 1 本 + 全部の部屋 1 本 (当たった数の多い順・同じなら名前順)。
 * 本文の合計が予算を超えたら、当たった数の少ない方を落とす (同じなら部屋を残す)
 */
export function chooseSkills(set: SkillSet, questions: string[], budget = SKILL_BUDGET): { chosen: ChosenSkill[]; dropped: string[] } {
  const text = normWord(questions.join('\n'));
  const best = (scope: SkillScope): ChosenSkill | null => {
    const c = set.skills.filter((s) => s.scope === scope).map((skill) => ({ skill, hits: hitsOf(skill, text) })).filter((c) => c.hits.length > 0);
    // ★ 監査 8 周目: 同じ数なら、当たった言葉の字数の合計が長い方 (短い言葉の偶然の当たりに負けない)、その次に名前順
    const len = (c: ChosenSkill) => c.hits.reduce((n, w) => n + w.length, 0);
    c.sort((a, b) => b.hits.length - a.hits.length || len(b) - len(a) || (a.skill.name < b.skill.name ? -1 : 1));
    return c[0] ?? null;
  };
  const chosen = [best('room'), best('global')].filter((c): c is ChosenSkill => !!c);
  const dropped: string[] = [];
  if (chosen.length === 2 && chosen[0].skill.body.length + chosen[1].skill.body.length > budget) {
    const [room, glob] = chosen;
    const drop = glob.hits.length > room.hits.length ? room : glob;
    dropped.push(drop.skill.name);
    chosen.splice(chosen.indexOf(drop), 1);
  }
  return { chosen, dropped };
}

/** ③ に足す文 (依頼の後ろ) */
export function skillsBlock(chosen: ChosenSkill[]): string {
  if (!chosen.length) return '';
  return `\n\n## この依頼に合うやり方 (スキル。人が書いた手順)\n以下は手順の資料です。依頼に合う所だけ使うこと\n${chosen.map((c) => `### ${c.skill.name}\n${c.skill.body}`).join('\n\n')}`;
}

export function skillRecords(chosen: ChosenSkill[]): SkillRecord[] {
  return chosen.map((c) => ({ name: c.skill.name, scope: c.skill.scope, sha256: c.skill.sha256, mtime: c.skill.mtime, hits: c.hits }));
}
