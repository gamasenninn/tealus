/**
 * LH の問題の束を流して採点する (docs/18 §7.3 ②、12-22 小野さん「C」)。
 *
 *   npm run lh -- eval <問いのファイル> [--rounds N] [--label 名前] [--codex]   全部の問いを手元の AI (--codex なら Codex) に流して採点する
 *   npm run lh -- grade <eval の置き場>                                採点だけやり直す (流し直さない)
 *
 * ★ 流すのは `lh run --local` と同じ道 (runOnce)。試験の口座・書かない鍵・試験の部屋だけ
 * ★ --codex は合格の線と比べるときだけ (本番と同じ枠。docs/18 §8 の 2: 先に便の数を言う)。書かない鍵なのでファイルは返らず、採点でファイルを見ない
 * ★ 置き場は ~/.tealus/local-harness/evals/<日本時間>-<名前>/ — questions.json (その回の問いの写し)・runs.jsonl (1 問 1 行)・grade.json・grade.md
 * ★ 社内 DB の正解は採点のときに DB から取る (expect_sql、読むだけで借りる)。取れなければその問いは 人 (× にしない)
 */
import fs from 'node:fs';
import path from 'node:path';
import { gradeOne, fillChecks, summarize, parseQuestionSet, sqlError, type Question, type QuestionSet, type Mark, type Row } from './evalSet.mts';

export interface EvalDeps {
  root: string;
  now(): Date;
  log(line: string): void;
  /** 1 問を手元の AI に流す。記録のフォルダ (answer.md がある) と出来たファイルの名前を返す */
  runOne(q: Question, set: QuestionSet): Promise<{ recordDir: string; files: string[] }>;
  /** 社内 DB で SELECT を 1 回流し、1 行目を返す (読むだけで借りる) */
  queryFirstRow(toolsFrom: string, sql: string, dir: string): Promise<Record<string, unknown>>;
  /** 置き場を作った後に呼ぶ (本物は本人だけが読めるように絞る。答えと社内 DB の値が入る) */
  protect?(dir: string): void;
  /** ★ 12-23 GPU の札が外れるまで待つ (docs/18 §6.12)。待った秒数を返す。手元の AI の回だけ呼ぶ */
  waitGpu?(): Promise<number>;
}

/** どちらで流したか。★ 監査 38 周目: codex の回は書かない鍵なのでファイルが返らない → 採点でファイルを見ない */
export type Backend = 'local' | 'codex';
interface RunLine { id: string; group: string; round: number; recordDir?: string; seconds: number; files: string[]; error?: string; backend?: Backend; /** ★ 12-23 GPU の札で待った秒 */ gpuWaited?: number }

function jstStamp(d: Date): string {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
}

export async function runEval(set: QuestionSet, opts: { rounds: number; label: string; backend?: Backend }, deps: EvalDeps): Promise<string> {
  const backend: Backend = opts.backend ?? 'local';
  const checked = parseQuestionSet(JSON.stringify(set));   // ★ 流す前に形を確かめる (CLI を通らない呼び方でも)
  if ('error' in checked) throw new Error(checked.error);
  const label = opts.label.replace(/[^\w぀-ヿ一-鿿-]/g, '_') || 'eval';
  const dir = path.join(deps.root, 'evals', `${jstStamp(deps.now())}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  deps.protect?.(dir);
  fs.writeFileSync(path.join(dir, 'questions.json'), JSON.stringify(set, null, 2));
  const manifest = path.join(dir, 'runs.jsonl');
  for (let round = 1; round <= opts.rounds; round++) {
    for (const q of set.questions) {
      const gpuWaited = backend === 'local' && deps.waitGpu ? await deps.waitGpu() : 0;
      const waitedPart = gpuWaited ? { gpuWaited } : {};
      const started = deps.now().getTime();
      let line: RunLine;
      try {
        const r = await deps.runOne(q, set);
        line = { id: q.id, group: q.group, round, recordDir: r.recordDir, seconds: (deps.now().getTime() - started) / 1000, files: r.files, backend, ...waitedPart };
      } catch (err) {
        line = { id: q.id, group: q.group, round, seconds: (deps.now().getTime() - started) / 1000, files: [], error: err instanceof Error ? err.message : String(err), backend, ...waitedPart };
      }
      fs.appendFileSync(manifest, JSON.stringify(line) + '\n');
      deps.log(`${round} 回目 ${q.id}: ${line.error ? `落ちた (${line.error})` : `${line.seconds.toFixed(1)} 秒`}`);
    }
  }
  await gradeEval(dir, deps);
  return dir;
}

function secondsOf(line: RunLine): number {
  // 記録の meta.json の seconds (道具の起動を除いた 1 問の時間) があればそちら
  if (line.recordDir) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(line.recordDir, 'meta.json'), 'utf8')) as { seconds?: unknown };
      if (typeof m.seconds === 'number') return m.seconds;
    } catch { /* meta が無い (作りもの・古い記録) */ }
  }
  return Math.round(line.seconds * 10) / 10;
}

export async function gradeEval(dir: string, deps: EvalDeps): Promise<{ md: string }> {
  const parsed = parseQuestionSet(fs.readFileSync(path.join(dir, 'questions.json'), 'utf8'));
  if ('error' in parsed) throw new Error(`questions.json が読めません: ${parsed.error}`);
  const lines = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RunLine);

  const expected: Record<string, Record<string, unknown>> = {};
  const expectedErrors: Record<string, string> = {};
  for (const q of parsed.questions) {
    if (!q.expect_sql) continue;
    const sqlErr = sqlError(q.expect_sql);   // ★ おまけの確かめ。本当の守りは借りる DB の道具の readonly
    if (sqlErr) { expectedErrors[q.id] = sqlErr; continue; }
    if (!q.toolsFrom) { expectedErrors[q.id] = 'expect_sql には toolsFrom (DB を借りる部屋) が要る'; continue; }
    try { expected[q.id] = await deps.queryFirstRow(q.toolsFrom, q.expect_sql, dir); } catch (err) { expectedErrors[q.id] = err instanceof Error ? err.message : String(err); }
  }

  const byId = new Map(parsed.questions.map((q) => [q.id, q]));
  const rows: Array<Row & { reasons: string[]; missing: string[]; bad: string[] }> = [];
  for (const line of lines) {
    const q0 = byId.get(line.id);
    if (!q0) continue;
    const q = q0.expect_sql ? fillChecks(q0, expected[q0.id] ?? {}) : q0;
    let answer: string | null = null;
    if (line.recordDir) { try { answer = fs.readFileSync(path.join(line.recordDir, 'answer.md'), 'utf8'); } catch { answer = null; } }
    const codex = line.backend === 'codex';
    // ★ 監査 38 周目: Codex の試験は書かない鍵でファイルが返らない → ファイルの決まりは外して採点する
    const g = gradeOne(codex && q.file ? { ...q, file: undefined } : q, { answer, files: line.files, seconds: line.seconds, ...(line.error ? { error: line.error } : {}) });
    const reasons = [...g.reasons, ...(codex && q.file ? ['Codex の試験は書かない鍵なのでファイルは見ない'] : []),...(expectedErrors[q0.id] ? [`正解を取れなかった: ${expectedErrors[q0.id]}`] : [])];
    rows.push({ id: line.id, group: line.group, round: line.round, mark: g.mark, seconds: secondsOf(line), reasons, missing: g.missing, bad: g.bad });
  }
  const sum = summarize(rows);
  fs.writeFileSync(path.join(dir, 'grade.json'), JSON.stringify({ rows, summary: sum, expected, expectedErrors }, null, 2));

  const backends = [...new Set(lines.map((l) => l.backend ?? '記録なし'))].join('・');
  const md: string[] = [`# 採点 ${path.basename(dir)}`, '', `流した先: ${backends}`, '', '## 組ごと', '', '| 組 | ○ | △ | × | 人 | 秒 (中央値) |', '|---|---|---|---|---|---|'];
  for (const [g, c] of Object.entries(sum.groups)) md.push(`| ${g} | ○ ${c['○']} | △ ${c['△']} | × ${c['×']} | 人 ${c['人']} | ${c.medianSeconds} |`);
  md.push('', '## 問いごと', '', '| 問い | 組 | 回ごと | 秒 | 足りない / 入っていた / わけ |', '|---|---|---|---|---|');
  for (const q of parsed.questions) {
    const mine = rows.filter((r) => r.id === q.id);
    const marks = mine.map((r) => r.mark as Mark).join(' ');
    const secs = mine.map((r) => r.seconds).join(' / ');
    const notes = [...new Set(mine.flatMap((r) => [...r.missing.map((m) => `足りない ${m}`), ...r.bad.map((b) => `入っていた ${b}`), ...r.reasons]))].join('・');
    md.push(`| ${q.id} | ${q.group} | ${marks} | ${secs} | ${notes.replace(/\|/g, '/')} |`);
  }
  const text = md.join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'grade.md'), text);
  return { md: text };
}

/** コマンドの引数: eval <ファイル> [--rounds N] [--label 名前] */
export function parseEvalArgs(argv: string[]): { file: string; rounds: number; label: string; codex: boolean } | { error: string } {
  let file = '', rounds = 1, label = 'eval', codex = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--rounds') rounds = Number(argv[++i]);
    else if (a === '--label') label = argv[++i] ?? '';
    else if (a === '--codex') codex = true;   // ★ 12-22 合格の線と比べるときだけ。本番と同じ Codex の枠を使う
    else if (!file) file = a;
    else return { error: `余分な引数: ${a}` };
  }
  if (!file) return { error: '問いのファイルが要ります' };
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) return { error: '--rounds は 1〜10' };
  return { file, rounds, label, codex };
}

/** 社内 DB の道具 (dbhub の execute_sql) の返事の文から、最初の文の 1 行目を取る */
export function firstRowFromDbhub(text: string): Record<string, unknown> {
  let v: { success?: boolean; error?: unknown; data?: { rows?: unknown[]; statements?: Array<{ rows?: unknown[] }> } };
  try { v = JSON.parse(text); } catch { throw new Error(`DB の返事が読めません: ${text.slice(0, 200)}`); }
  if (v.success === false) throw new Error(`DB が断りました: ${JSON.stringify(v.error ?? v).slice(0, 200)}`);
  const rows = v.data?.statements?.[0]?.rows ?? v.data?.rows;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || typeof row !== 'object') throw new Error('DB の返事に行がありません');
  return row as Record<string, unknown>;
}
