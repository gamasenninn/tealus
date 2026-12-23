/**
 * LH の問題の束を流して採点する (docs/18 §7.3 ②)。外 (手元の AI・社内 DB) は作りものに差し替える
 */
import { describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runEval, gradeEval, firstRowFromDbhub, parseEvalArgs, type EvalDeps } from '../../src/lh/evalRun.mts';
import type { QuestionSet } from '../../src/lh/evalSet.mts';

const set: QuestionSet = {
  room: 'room-test', as: 'user-g', asName: 'G',
  questions: [
    { id: 'calc', group: '普通', prompt: '@アシスタント 2000 円を 27 万人', all: [{ num: 540000000 }] },
    { id: 'db', group: '普通', prompt: '@アシスタント 12月18日の売上', toolsFrom: 'room-db', expect_sql: 'SELECT COUNT(*) n, SUM(x) total FROM t', all: [{ num: '{{n}}' }, { num: '{{total}}' }] },
    { id: 'pdf', group: '普通', prompt: '@アシスタント 見積を PDF で', all: ['23,100'], file: 'pdf' },
  ],
};

function makeDeps(answers: Record<string, string | Error>, opts: { row?: Record<string, unknown> | Error } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-eval-'));
  const ran: Array<{ id: string; toolsFrom?: string; until?: string; prompt: string }> = [];
  const queries: Array<{ toolsFrom: string; sql: string }> = [];
  let tick = 0;
  const deps: EvalDeps = {
    root,
    now: () => new Date(Date.UTC(2026, 11, 22, 10, 0, tick++)),
    log: () => undefined,
    runOne: async (q) => {
      ran.push({ id: q.id, prompt: q.prompt, ...(q.toolsFrom ? { toolsFrom: q.toolsFrom } : {}) });
      const a = answers[q.id];
      if (a instanceof Error) throw a;
      const recordDir = path.join(root, 'runs', `${q.id}-${ran.length}`);
      fs.mkdirSync(recordDir, { recursive: true });
      fs.writeFileSync(path.join(recordDir, 'answer.md'), a ?? '');
      return { recordDir, files: q.id === 'pdf' ? ['見積書.pdf'] : [] };
    },
    queryFirstRow: async (toolsFrom, sql) => {
      queries.push({ toolsFrom, sql });
      if (opts.row instanceof Error) throw opts.row;
      return opts.row ?? { n: 7, total: '1234500.0000' };
    },
  };
  return { deps, ran, queries, root };
}

describe('runEval', () => {
  test('全部の問いを回数分流し、置き場に一覧を残して採点する', async () => {
    const { deps, ran } = makeDeps({ calc: '5億4,000万円', db: '7件、1,234,500円', pdf: '合計 23,100 円' });
    const dir = await runEval(set, { rounds: 2, label: 'gemma' }, deps);
    expect(ran.map((r) => r.id)).toEqual(['calc', 'db', 'pdf', 'calc', 'db', 'pdf']);
    expect(ran[1].toolsFrom).toBe('room-db');
    expect(path.basename(dir)).toMatch(/^20261222-190000-gemma$/);
    const manifest = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(manifest).toHaveLength(6);
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8'));
    expect(g.rows.map((r: { mark: string }) => r.mark)).toEqual(['○', '○', '○', '○', '○', '○']);
    expect(fs.readFileSync(path.join(dir, 'grade.md'), 'utf8')).toMatch(/普通.*○ 6/);
  });

  test('★ 12-23 GPU の札: 手元の AI の回は問いの前ごとに待ち、待った秒を一覧に残す (codex の回は待たない)', async () => {
    const { deps, ran } = makeDeps({ calc: '5億4,000万円', db: '7件、1,234,500円', pdf: '合計 23,100 円' });
    const order: string[] = [];
    let n = 0;
    deps.waitGpu = async () => { order.push(`wait${ran.length}`); n++; return n === 2 ? 90 : 0; };
    const dir = await runEval(set, { rounds: 1, label: 'gpu' }, deps);
    expect(order).toEqual(['wait0', 'wait1', 'wait2']);   // 問いの前ごと
    const manifest = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l));
    expect(manifest.map((m: { gpuWaited?: number }) => m.gpuWaited)).toEqual([undefined, 90, undefined]);
    const c = makeDeps({ calc: 'x', db: 'x', pdf: 'x' });
    let called = 0;
    c.deps.waitGpu = async () => { called++; return 0; };
    await runEval(set, { rounds: 1, label: 'cx', backend: 'codex' }, c.deps);
    expect(called).toBe(0);
  });

  test('★ 1 問が落ちても止めずに続け、その問いは ×', async () => {
    const { deps, ran } = makeDeps({ calc: new Error('時間切れ'), db: '7件 1234500円', pdf: '23,100 円' });
    const dir = await runEval(set, { rounds: 1, label: 'x' }, deps);
    expect(ran).toHaveLength(3);
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8'));
    expect(g.rows[0]).toMatchObject({ id: 'calc', mark: '×' });
    expect(g.rows[0].reasons.join()).toMatch(/時間切れ/);
  });

  test('★ 問いのファイルの写しを置き場に残す (後で正解を直しても、その回の決まりで採点し直せる)', async () => {
    const { deps } = makeDeps({ calc: '5億4000万', db: '7 1234500', pdf: '23,100' });
    const dir = await runEval(set, { rounds: 1, label: 'x' }, deps);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'questions.json'), 'utf8')).questions).toHaveLength(3);
  });
});

describe('gradeEval', () => {
  test('★ 社内 DB の正解は採点のときに取る (問い 1 つにつき 1 回)', async () => {
    const { deps, queries } = makeDeps({ calc: '5億4000万', db: '9件 4,100,000円', pdf: '23,100' }, { row: { n: 9, total: 4100000 } });
    const dir = await runEval(set, { rounds: 2, label: 'x' }, deps);
    expect(queries).toEqual([{ toolsFrom: 'room-db', sql: 'SELECT COUNT(*) n, SUM(x) total FROM t' }]);
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8'));
    expect(g.rows.filter((r: { id: string }) => r.id === 'db').map((r: { mark: string }) => r.mark)).toEqual(['○', '○']);
    expect(g.expected.db).toEqual({ n: 9, total: 4100000 });
  });

  test('★ DB が読めなければ、その問いは 人 (× にしない)', async () => {
    const { deps } = makeDeps({ calc: '5億4000万', db: '8件', pdf: '23,100' }, { row: new Error('つながらない') });
    const dir = await runEval(set, { rounds: 1, label: 'x' }, deps);
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8'));
    expect(g.rows.find((r: { id: string }) => r.id === 'db')).toMatchObject({ mark: '人' });
    expect(g.expectedErrors.db).toMatch(/つながらない/);
  });

  test('採点だけやり直せる (流し直さない)', async () => {
    const { deps, ran } = makeDeps({ calc: '5億4000万', db: '7 1234500', pdf: '23,100' });
    const dir = await runEval(set, { rounds: 1, label: 'x' }, deps);
    const before = ran.length;
    await gradeEval(dir, deps);
    expect(ran.length).toBe(before);
  });

  test('★ expect_sql が SELECT / WITH でなければ、流す前に断る (1 問も流さない・DB に触らない)', async () => {
    const bad: QuestionSet = { ...set, questions: [{ ...set.questions[1], expect_sql: 'DELETE FROM t' }] };
    const { deps, queries, ran } = makeDeps({ db: '8' });
    await expect(runEval(bad, { rounds: 1, label: 'x' }, deps)).rejects.toThrow(/SELECT/);
    expect(ran).toEqual([]);
    expect(queries).toEqual([]);
  });

});

describe('firstRowFromDbhub (社内 DB の道具の返事から 1 行目)', () => {
  test.each([
    ['1 つの文', { success: true, data: { rows: [{ n: 8 }], count: 1 } }],
    ['複数の文 (最初の文の 1 行目)', { success: true, data: { statements: [{ sql: 's', rows: [{ n: 8 }] }, { rows: [{ n: 9 }] }] } }],
  ])('%s', (_name, body) => {
    expect(firstRowFromDbhub(JSON.stringify(body))).toEqual({ n: 8 });
  });

  test.each([
    ['行が無い', { success: true, data: { rows: [] } }],
    ['失敗', { success: false, error: 'readonly' }],
  ])('★ 断る: %s', (_name, body) => {
    expect(() => firstRowFromDbhub(JSON.stringify(body))).toThrow();
  });

  test('★ JSON でない返事も断る', () => {
    expect(() => firstRowFromDbhub('Error: syntax')).toThrow(/Error: syntax/);
  });
});

// ★ 12-22 合格の線と比べるため、同じ束を Codex でも流す (既定は手元の AI のまま)
describe('parseEvalArgs --codex', () => {
  test('既定は手元の AI', () => {
    expect(parseEvalArgs(['q.json'])).toEqual({ file: 'q.json', rounds: 1, label: 'eval', codex: false });
  });
  test('--codex で Codex', () => {
    expect(parseEvalArgs(['q.json', '--codex', '--label', 'x'])).toEqual({ file: 'q.json', rounds: 1, label: 'x', codex: true });
  });
});

// ★ 監査 38 周目: Codex の回はファイルが返らない (試験は書かない鍵) → ファイルの決まりで下げない・どちらで流したかを残す
describe('runEval backend', () => {
  test('codex の回は 1 行ごとに印を残し、ファイルの決まりで下げない', async () => {
    const { deps } = makeDeps({ calc: '5億4,000万円', db: '7件 1,234,500円', pdf: '合計 23,100 円' });
    const noFiles: EvalDeps = { ...deps, runOne: async (q, s) => ({ ...(await deps.runOne(q, s)), files: [] }) };
    const dir = await runEval(set, { rounds: 1, label: 'cx', backend: 'codex' }, noFiles);
    const manifest = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(manifest.every((l: { backend: string }) => l.backend === 'codex')).toBe(true);
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8'));
    const pdf = g.rows.find((r: { id: string }) => r.id === 'pdf');
    expect(pdf.mark).toBe('○');
    expect(pdf.reasons.join()).toMatch(/ファイルは見ない/);
    expect(fs.readFileSync(path.join(dir, 'grade.md'), 'utf8')).toMatch(/流した先: codex/);
  });
  test('既定は local (手元の AI はファイルを見る)', async () => {
    const { deps } = makeDeps({ calc: '5億4,000万円', db: '7件 1,234,500円', pdf: '合計 23,100 円' });
    const noFiles: EvalDeps = { ...deps, runOne: async (q, s) => ({ ...(await deps.runOne(q, s)), files: [] }) };
    const dir = await runEval(set, { rounds: 1, label: 'lo' }, noFiles);
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8'));
    expect(g.rows.find((r: { id: string }) => r.id === 'pdf').mark).toBe('△');
    expect(fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8')).toMatch(/"backend":"local"/);
    expect(fs.readFileSync(path.join(dir, 'grade.md'), 'utf8')).toMatch(/流した先: local/);
  });
});
