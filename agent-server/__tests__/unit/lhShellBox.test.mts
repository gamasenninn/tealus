/**
 * LH 12-19 (小野さん「シェル用のサンドボックスの構築」、docs/18 §4.8) — ③ の Python を Docker の箱で 1 回ずつ動かす。
 * ★ 柵は 12-15 に手元で 9 項目確かめた形をそのまま使う。ここではハーネス側の間違い (違うフォルダを渡す・箱を消し忘れる・
 *   鍵を渡す・リンクをたどる) をテストで固定する (§4.8「ハーネス自身の間違い → テストで固定する」)。実際の Docker で柵が効くかは lhShellBoxDocker の試し
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  boxArgs, runInBox, makeWorkDir, removeWorkDir, collectOutputs, cleanupStale, withShell, wantedKinds, claimedButMissing, missingFilesNote,
  icaclsArgs, boxCreatedMs, workRoot, shellLogPath, harnessRoot, dirUsage, DEFAULT_LIMITS, BOX_PREFIX, BOX_LABEL,
  type DockerRunner, type ExecResult, type ShellLogEntry, type ShellState,
} from '../../src/lh/shellBox.mts';
import type { Bridge } from '../../src/lh/toolBridge.mts';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'lhbox-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const OK: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false };
type Call = { args: string[]; input?: string };
/** 呼ばれた docker の引数を覚えて、決めた答えを返す偽物 */
function fakeDocker(answer: Partial<ExecResult> = {}, rm: Partial<ExecResult> | Error = { code: 1, stderr: 'Error: No such container: x' }): DockerRunner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async exec(args, opts) {
      calls.push({ args, input: opts?.input });
      if (args[0] === 'run') return { ...OK, stdout: 'ok\n', ...answer };
      if (args[0] === 'rm') { if (rm instanceof Error) throw rm; return { ...OK, ...rm }; }
      return OK;
    },
  };
}
const runCall = (d: { calls: Call[] }) => d.calls.find((c) => c.args[0] === 'run')!;
const nameOf = (c: Call) => c.args[c.args.indexOf('--name') + 1];

describe('boxArgs: 12-15 に効いた柵 (引数の全体を固定する。--network host や 2 つ目の -v が足されたら落ちる)', () => {
  test('全体', () => {
    expect(boxArgs({ name: 'lh-box-1-abc-1', workDir: 'C:/w/req1', image: 'tealus-lh-box:1', limits: DEFAULT_LIMITS })).toEqual([
      'run', '--rm', '-i', '--name', 'lh-box-1-abc-1',
      '--label', BOX_LABEL,
      '--pull', 'never',
      '--network', 'none',
      '--user', '1000:1000',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--read-only',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
      '--memory', '512m',
      '--memory-swap', '512m',
      '--cpus', '1',
      '--pids-limit', '64',
      '-v', 'C:/w/req1:/work',
      '-w', '/work',
      'tealus-lh-box:1',
      'timeout', '-k', '5', '60',
      'python3', '-',
    ]);
  });
});

describe('runInBox', () => {
  test('台本は標準入力で渡し (/work に書かない)、終わったら名前で消す', async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker();
    const r = await runInBox({ code: 'print("ok")', workDir: dir, step: 1, docker: d, root });
    expect(runCall(d).input).toBe('print("ok")');
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(r).toMatchObject({ exitCode: 0, stdout: 'ok\n', removeFailed: false });
    const name = nameOf(runCall(d));
    expect(name.startsWith(BOX_PREFIX)).toBe(true);
    expect(d.calls.map((c) => c.args)).toContainEqual(['rm', '-f', name]);
    expect(r.name).toBe(name);
  });
  test('★ /work の中がリンクにすり替えられていても、ハーネスは何も書かない (監査 1 周目の 1)', async () => {
    const dir = makeWorkDir(root);
    const target = path.join(root, 'host-file.txt');
    fs.writeFileSync(target, 'host');
    try { fs.symlinkSync(target, path.join(dir, '.lh'), 'file'); } catch { /* Windows で権限が無ければリンク無しで確かめる */ }
    await runInBox({ code: 'x = 1', workDir: dir, step: 2, docker: fakeDocker(), root });
    expect(fs.readFileSync(target, 'utf8')).toBe('host');
  });
  test('箱の中の timeout (124) で早く終わったら、時間切れにしない (台本が自分で 124 で終わった)', async () => {
    const dir = makeWorkDir(root);
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: fakeDocker({ code: 124 }), root });
    expect(r.timedOut).toBe(false);
  });
  test('外の時間切れでも名前で消し、時間切れと返す', async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker({ code: null, timedOut: true });
    const r = await runInBox({ code: 'while True: pass', workDir: dir, step: 2, docker: d, root });
    expect(r.timedOut).toBe(true);
    expect(d.calls.some((c) => c.args[0] === 'rm' && c.args[2] === r.name)).toBe(true);
  });
  test('docker が投げても名前で消す', async () => {
    const dir = makeWorkDir(root);
    const calls: string[][] = [];
    const d: DockerRunner = { async exec(args) { calls.push(args); if (args[0] === 'run') throw new Error('spawn docker ENOENT'); return OK; } };
    await expect(runInBox({ code: 'x', workDir: dir, step: 1, docker: d, root })).rejects.toThrow('ENOENT');
    expect(calls.some((c) => c[0] === 'rm')).toBe(true);
  });
  test('★ 消すのに失敗したら 1 回やり直し、それでもだめなら removeFailed (監査 1 周目の 5)', async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker({}, { code: 1, stderr: 'Error response from daemon: timeout' });
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: d, root });
    expect(r.removeFailed).toBe(true);
    expect(d.calls.filter((c) => c.args[0] === 'rm').length).toBeGreaterThanOrEqual(2);
  });
  test('消す docker が投げても removeFailed', async () => {
    const dir = makeWorkDir(root);
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: fakeDocker({}, new Error('hang')), root });
    expect(r.removeFailed).toBe(true);
  });
  test('1 回ごとに違う名前・名前から作った時刻が読める', async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker();
    const a = await runInBox({ code: 'x', workDir: dir, step: 1, docker: d, root });
    const b = await runInBox({ code: 'x', workDir: dir, step: 2, docker: d, root });
    expect(a.name).not.toBe(b.name);
    expect(Math.abs((boxCreatedMs(a.name) ?? 0) - Date.now())).toBeLessThan(5_000);
  });
  test('作業のフォルダの外のフォルダは渡さない (ハーネスの間違いを止める)', async () => {
    const d = fakeDocker();
    await expect(runInBox({ code: 'x', workDir: os.tmpdir(), step: 1, docker: d, root })).rejects.toThrow(/作業のフォルダ/);
    expect(d.calls).toHaveLength(0);
  });
});

describe('置き場', () => {
  test('作業のフォルダと記録は ~/.tealus/local-harness の下 (repo の外)', () => {
    const home = path.join('H:', 'home');
    expect(workRoot(home)).toBe(path.join(home, '.tealus', 'local-harness', 'work'));
    expect(path.dirname(path.dirname(shellLogPath(home, new Date('2026-12-19T00:00:00Z'))))).toBe(harnessRoot(home));
    expect(path.basename(shellLogPath(home, new Date('2026-12-18T16:00:00Z')))).toBe('2026-12-19.jsonl');   // JST の日付
  });
  test('makeWorkDir は root の下に空のフォルダを毎回別に作る', () => {
    const a = makeWorkDir(root);
    const b = makeWorkDir(root);
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(root);
    expect(fs.readdirSync(a)).toEqual([]);
  });
  test('removeWorkDir は root の真下だけ消す', () => {
    const a = makeWorkDir(root);
    fs.writeFileSync(path.join(a, 'x.txt'), 'x');
    removeWorkDir(a, root);
    expect(fs.existsSync(a)).toBe(false);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lhbox-out-'));
    try {
      expect(() => removeWorkDir(outside, root)).toThrow(/作業のフォルダ/);
      expect(() => removeWorkDir(root, root)).toThrow(/作業のフォルダ/);
      expect(fs.existsSync(outside)).toBe(true);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });
  test('collectOutputs は直下のふつうのファイルだけ・数と大きさに上限', () => {
    const a = makeWorkDir(root);
    fs.writeFileSync(path.join(a, '.hidden'), 'x');
    fs.writeFileSync(path.join(a, '売上.xlsx'), Buffer.alloc(10));
    fs.writeFileSync(path.join(a, 'big.bin'), Buffer.alloc(200));
    fs.mkdirSync(path.join(a, 'sub'));
    fs.writeFileSync(path.join(a, 'sub', 'y.png'), 'y');
    const r = collectOutputs(a, { maxFiles: 5, maxBytes: 100 });
    expect(r.files.map((f) => f.name)).toEqual(['売上.xlsx']);
    expect(r.files[0].data.length).toBe(10);
    expect(r.skipped).toEqual(['big.bin (大きすぎる)']);
  });
  test('collectOutputs はリンクを出さない (このマシンのファイルを部屋に出さない)', () => {
    const a = makeWorkDir(root);
    const target = path.join(root, 'secret.txt');
    fs.writeFileSync(target, 'secret');
    let linked = true;
    try { fs.symlinkSync(target, path.join(a, 'leak.txt'), 'file'); } catch { linked = false; }
    expect(collectOutputs(a).files.map((f) => f.name)).toEqual([]);
    if (!linked) console.warn('リンクを作れない環境 (Windows の権限) なので、リンクの場合はここでは確かめていない');
  });
  test('collectOutputs は数の上限を超えた分を skipped に入れる', () => {
    const a = makeWorkDir(root);
    for (const n of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(a, n), n);
    const r = collectOutputs(a, { maxFiles: 2, maxBytes: 100 });
    expect(r.files).toHaveLength(2);
    expect(r.skipped).toEqual(['c.txt (数の上限)']);
  });
});

describe('cleanupStale: 落ちた後に残った箱とフォルダを起動時に消す (★ 古い物だけ。監査 1 周目の 4)', () => {
  const now = Date.now();
  const oldName = `${BOX_PREFIX}${Math.floor((now - 3600_000) / 1000)}-aaaa-1`;
  const newName = `${BOX_PREFIX}${Math.floor((now - 60_000) / 1000)}-bbbb-1`;
  test('30 分より古い箱とフォルダだけ消す (走っている便・CLI の物は残す)', async () => {
    const oldDir = makeWorkDir(root);
    const newDir = makeWorkDir(root);
    const t = new Date(now - 3600_000);
    fs.utimesSync(oldDir, t, t);
    const calls: string[][] = [];
    const d: DockerRunner = {
      async exec(args) {
        calls.push(args);
        if (args[0] === 'ps') return { ...OK, stdout: `${oldName}\n${newName}\nother-box\n` };
        return OK;
      },
    };
    const r = await cleanupStale(root, d, { now });
    expect(calls[0]).toEqual(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}']);
    expect(calls).toContainEqual(['rm', '-f', oldName]);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(newDir)).toBe(true);
    expect(r).toEqual({ boxes: 1, dirs: 1, failed: 0 });
  });
  test('docker を渡さなければフォルダだけ (スイッチが切れていても部屋のデータ入りのフォルダは消す)', async () => {
    const oldDir = makeWorkDir(root);
    const t = new Date(now - 3600_000);
    fs.utimesSync(oldDir, t, t);
    expect(await cleanupStale(root, null, { now })).toEqual({ boxes: 0, dirs: 1, failed: 0 });
  });
  test('root が無くても落ちない', async () => {
    await expect(cleanupStale(path.join(root, 'none'), fakeDocker())).resolves.toEqual({ boxes: 0, dirs: 0, failed: 0 });
  });
  test('boxCreatedMs は読めない名前で null', () => {
    expect(boxCreatedMs('other')).toBeNull();
    expect(boxCreatedMs(`${BOX_PREFIX}1766000000-ab-1`)).toBe(1766000000_000);
  });
});

describe('withShell: ③ の道具 run_python', () => {
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('道具を 1 つ足し、ほかの道具は元の橋へ', async () => {
    const dir = makeWorkDir(root);
    const b = withShell(base, { workDir: dir, docker: fakeDocker(), root });
    expect(b.specs.map((s) => s.function.name)).toEqual(['run_python']);
    expect(await b.call('list_rooms', {})).toBe('base');
  });
  test('結果に終わり方・出力・/work のファイルを返し、記録に全文を残し、回数を数える', async () => {
    const dir = makeWorkDir(root);
    fs.writeFileSync(path.join(dir, 'out.png'), Buffer.alloc(3));
    const log: ShellLogEntry[] = [];
    const state: ShellState = { ran: 0, removeFailed: false };
    const b = withShell(base, { workDir: dir, docker: fakeDocker({ stdout: 'done\n', stderr: 'warn\n' }), root, log: (e) => log.push(e), state });
    const out = await b.call('run_python', { code: 'print("done")' });
    expect(out).toMatch(/終了コード: 0/);
    expect(out).toMatch(/done/);
    expect(out).toMatch(/warn/);
    expect(out).toMatch(/out\.png/);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ code: 'print("done")', exitCode: 0, stdoutChars: 5, stderrChars: 5, timedOut: false, removeFailed: false });
    expect(state.ran).toBe(1);
  });
  test('時間切れはそう伝える', async () => {
    const dir = makeWorkDir(root);
    const b = withShell(base, { workDir: dir, docker: fakeDocker({ code: null, timedOut: true }), root });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/時間切れ/);
  });
  test('★ 箱を消せなかったら印を付け、その依頼ではもう動かさない', async () => {
    const dir = makeWorkDir(root);
    const state: ShellState = { ran: 0, removeFailed: false };
    const d = fakeDocker({}, { code: 1, stderr: 'daemon timeout' });
    const b = withShell(base, { workDir: dir, docker: d, root, state });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/箱を止められませんでした/);
    expect(state.removeFailed).toBe(true);
    const before = d.calls.length;
    expect(await b.call('run_python', { code: 'y' })).toMatch(/もう箱を動かしません/);
    expect(d.calls.length).toBe(before);
  });
  test('code が空なら動かさない', async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker();
    const b = withShell(base, { workDir: dir, docker: d, root });
    expect(await b.call('run_python', {})).toMatch(/エラー/);
    expect(d.calls).toHaveLength(0);
  });
  test('docker が無いときはエラーの文を返す (投げない)', async () => {
    const dir = makeWorkDir(root);
    const d: DockerRunner = { async exec(args) { if (args[0] === 'run') throw new Error('spawn docker ENOENT'); return OK; } };
    const b = withShell(base, { workDir: dir, docker: d, root });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/エラー.*ENOENT/);
  });
  test('説明に式の書き方がある (pandas の to_excel は値になる。CLI の試しで 3/3 合計が値だった)', () => {
    expect(withShell(base, { workDir: 'x' }).specs[0].function.description).toMatch(/=SUM/);
  });
});

describe('★ 12-19 wantedKinds: 依頼にあるファイルの種類が /work にまだ無ければ知らせる (Gemma 26B が 3/3 で xlsx を黙って落とした)', () => {
  test('作る言葉がある依頼から種類を拾う', () => {
    expect(wantedKinds('表 (xlsx) と棒グラフ (png) とスライド 1 枚 (pptx) にして')).toEqual(['xlsx', 'png', 'pptx']);
    expect(wantedKinds('Excel にまとめて、PowerPoint も')).toEqual(['xlsx', 'pptx']);
    expect(wantedKinds('売上を教えて')).toEqual([]);
  });
  test('★ 作る言葉が無ければ拾わない (監査 1 周目: 「この pdf の合計」「グラフを見ると」)', () => {
    expect(wantedKinds('この pdf の合計を計算して')).toEqual([]);
    expect(wantedKinds('グラフを見ると何が分かる？')).toEqual([]);
  });
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('足りない種類を結果の後ろに書き添える', async () => {
    const dir = makeWorkDir(root);
    fs.writeFileSync(path.join(dir, 'g.png'), 'x');
    const b = withShell(base, { workDir: dir, docker: fakeDocker(), root, wanted: ['xlsx', 'png'] });
    const out = await b.call('run_python', { code: 'x' });
    expect(out).toMatch(/依頼にある xlsx のファイルがまだ \/work にありません/);
    expect(out).not.toMatch(/png のファイルがまだ/);
  });
  test('揃っていれば何も足さない', async () => {
    const dir = makeWorkDir(root);
    fs.writeFileSync(path.join(dir, 'a.xlsx'), 'x');
    const b = withShell(base, { workDir: dir, docker: fakeDocker(), root, wanted: ['xlsx'] });
    expect(await b.call('run_python', { code: 'x' })).not.toMatch(/まだ \/work に/);
  });
});

describe('★ 12-19 claimedButMissing: 答えに出てくるのに出来ていないファイル (CLI の試しで「sales_report_fixed.xlsx」と書いたが無かった)', () => {
  test('出来たファイルに無い名前を返す', () => {
    const answer = '- **sales_report_fixed.xlsx**: 表\n- sales_chart.png: グラフ\n- `スライド.pptx` も作りました';
    expect(claimedButMissing(answer, ['sales_report.xlsx', 'sales_chart.png', 'スライド.pptx'], ['xlsx'])).toEqual(['sales_report_fixed.xlsx']);
  });
  test('★ 合っている答えに付けない (監査 1 周目の 2 の 4 例)', () => {
    const made = ['売上.xlsx'];
    expect(claimedButMissing('表は売上.xlsx に入れました', made, ['xlsx'])).toEqual([]);
    expect(claimedButMissing('package.json の scripts を見てください', made, ['xlsx'])).toEqual([]);
    expect(claimedButMissing('部屋にある見積.pdf を読みました', made, ['xlsx'])).toEqual([]);
    expect(claimedButMissing('https://example.com/a.png を参照', made, ['png'])).toEqual([]);
  });
  test('同じ名前は 1 回・種類が無ければ見ない', () => {
    expect(claimedButMissing('a.xlsx と a.xlsx', [], ['xlsx'])).toEqual(['a.xlsx']);
    expect(claimedButMissing('a.xlsx', [], [])).toEqual([]);
  });
  test('missingFilesNote は無ければ空', () => {
    expect(missingFilesNote([], ['a.png'])).toBe('');
    expect(missingFilesNote(['b.xlsx'], ['a.png'])).toMatch(/b\.xlsx.*出来ていません[\s\S]*a\.png/);
  });
});

describe('★ 監査 2 周目', () => {
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('早い 137 (メモリの上限) は時間切れにせず、そう伝える', async () => {
    const dir = makeWorkDir(root);
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: fakeDocker({ code: 137 }), root });
    expect(r.timedOut).toBe(false);
    const b = withShell(base, { workDir: dir, docker: fakeDocker({ code: 137 }), root });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/137.*メモリの上限/);
  });
  test('上限の秒まで走った 124 は時間切れ', async () => {
    const dir = makeWorkDir(root);
    let t = 0;
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: fakeDocker({ code: 124 }), root, now: () => (t += 61_000) });
    expect(r.timedOut).toBe(true);
  });
  test('docker が投げて消すのにも失敗したら、その依頼ではもう動かさない', async () => {
    const dir = makeWorkDir(root);
    const state: ShellState = { ran: 0, removeFailed: false };
    const d: DockerRunner = { async exec(args) { if (args[0] === 'run') throw new Error('kill failed'); return { ...OK, code: 1, stderr: 'daemon' }; } };
    const b = withShell(base, { workDir: dir, docker: d, root, state });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/エラー/);
    expect(state.removeFailed).toBe(true);
  });
  test(`1 便で動かすのは ${8} 回まで`, async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker();
    const b = withShell(base, { workDir: dir, docker: d, root });
    for (let i = 0; i < 8; i++) await b.call('run_python', { code: 'x' });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/もう 8 回/);
    expect(d.calls.filter((c) => c.args[0] === 'run')).toHaveLength(8);
  });
  test('元のファイル (依頼に出てくる名前) は「出来ていません」にしない・種類にも数えない', () => {
    const req = '売上.xlsx を元にグラフを作って';
    expect(wantedKinds(req)).toEqual(['png']);
    expect(claimedButMissing('売上.xlsx のデータからグラフ.png を作りました', ['グラフ.png'], wantedKinds(req), req)).toEqual([]);
  });
  test('★ 監査 3 周目: 「その名前で作って」の名前は元のファイルにしない', () => {
    const req = '月別売上.xlsx を作って';
    expect(wantedKinds(req)).toEqual(['xlsx']);
    expect(claimedButMissing('月別売上.xlsx を作りました', [], wantedKinds(req), req)).toEqual(['月別売上.xlsx']);
    const req2 = 'sales.xlsx という名前で表を作って';
    expect(claimedButMissing('sales.xlsx を作成しました。', ['sales.png'], wantedKinds(req2), req2)).toEqual(['sales.xlsx']);
  });
  test('★ 監査 3 周目: 元のファイルは「.拡張子」だけ消し、前の言葉の種類は残す', () => {
    expect(wantedKinds('グラフを売上.xlsxから作って')).toEqual(['png']);
    expect(wantedKinds('売上の表とグラフを作ってreport.pptxにまとめて')).toEqual(['xlsx', 'png', 'pptx']);
  });
  test('★ 監査 4 周目: 空白なしで元と出来上がりを続けても、元のファイルに付けない', () => {
    const cases: Array<[string, string, string[], string[]]> = [
      ['売上.xlsxを元に集計.xlsxを作って', '売上.xlsxを元に集計.xlsxを作りました', ['集計.xlsx'], ['xlsx']],
      ['data.csvからレポート.pptxを作って', 'data.csvからレポート.pptxを作りました', ['レポート.pptx'], ['pptx']],
      ['売上.xlsxを使ってsales.pngを作成して', '売上.xlsxを使ってsales.pngを作成しました', ['sales.png'], ['png']],
    ];
    for (const [req, ans, made, kinds] of cases) {
      expect(wantedKinds(req)).toEqual(kinds);
      expect(claimedButMissing(ans, made, wantedKinds(req), req)).toEqual([]);
    }
  });
  test('★ 監査 4 周目: 変換・グラフ化・集計のふつうの依頼で、元のファイルに付けない', () => {
    const cases: Array<[string, string, string[]]> = [
      ['data.csv を xlsx にして', 'data.csv を data.xlsx にしました', ['data.xlsx']],
      ['売上.xlsx をグラフにして', '売上.xlsx を sales.png にしました', ['sales.png']],
      ['売上.xlsx のグラフを作って', '売上.xlsx のグラフ graph.png です', ['graph.png']],
      ['売上.xlsx を集計して表にまとめて', '売上.xlsx から 集計.xlsx を作りました', ['集計.xlsx']],
      ['添付の売上.xlsxをPDFにして', '売上.xlsxを売上.pdfにしました', ['売上.pdf']],
    ];
    for (const [req, ans, made] of cases) expect(claimedButMissing(ans, made, wantedKinds(req), req)).toEqual([]);
    expect(wantedKinds('data.csv を xlsx にして')).toEqual(['xlsx']);
    expect(wantedKinds('添付の売上.xlsxをPDFにして')).toEqual(['pdf']);
  });
  test('★ 監査 4 周目: 「拡張子.xlsxのファイル」・全角の空白入りの名前', () => {
    expect(claimedButMissing('拡張子.xlsxのファイルです', ['売上.xlsx'], ['xlsx'])).toEqual([]);
    expect(claimedButMissing('売上　集計.xlsx を作りました', ['売上　集計.xlsx'], ['xlsx'])).toEqual([]);
  });
  test('★ 監査 3 周目: 形式の話の「.xlsx」は拾わない・空白入りの名前', () => {
    const made = ['売上.xlsx'];
    expect(claimedButMissing('売上.xlsx を作りました（.xlsx形式）', made, ['xlsx'])).toEqual([]);
    expect(claimedButMissing('売上.xlsxを作りました。形式は.xlsxです', made, ['xlsx'])).toEqual([]);
    expect(claimedButMissing('拡張子は.xlsxです', made, ['xlsx'])).toEqual([]);
    expect(claimedButMissing('売上 集計.xlsx を作りました', ['売上 集計.xlsx'], ['xlsx'])).toEqual([]);
    expect(claimedButMissing('sales (1).xlsx を作りました', ['sales (1).xlsx'], ['xlsx'])).toEqual([]);
    expect(claimedButMissing('売上_fixed.xlsx を作り直しました', made, ['xlsx'])).toEqual(['売上_fixed.xlsx']);
  });
  test('助詞が直に続いても拾う・英数字でない拡張子で誤発火しない', () => {
    expect(claimedButMissing('sales_fixed.xlsxを作り直しました', ['sales.xlsx'], ['xlsx'])).toEqual(['sales_fixed.xlsx']);
    expect(claimedButMissing('完了です. v1. done.', ['売上.まとめ'], [])).toEqual([]);
  });
  test('removeWorkDir は中のフォルダへのリンクを、リンクの先に下りずに消す', () => {
    const dir = makeWorkDir(root);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'a');
    let linked = true;
    try { fs.symlinkSync(outside, path.join(dir, 'link'), 'junction'); } catch { linked = false; }
    removeWorkDir(dir, root);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('k');
    if (!linked) console.warn('リンクを作れない環境なので、リンクの場合は確かめていない');
  });
  test('cleanupStale は 1 つ消せなくても残りを続け、消せなかった数を返す', async () => {
    const now = Date.now();
    const a = makeWorkDir(root);
    const b = makeWorkDir(root);
    const t = new Date(now - 3600_000);
    fs.utimesSync(a, t, t);
    fs.utimesSync(b, t, t);
    const calls: string[][] = [];
    const d: DockerRunner = {
      async exec(args) {
        calls.push(args);
        if (args[0] === 'ps') return { ...OK, stdout: `${BOX_PREFIX}${Math.floor((now - 3600_000) / 1000)}-aa-1\n` };
        return { ...OK, code: 1, stderr: 'daemon' };
      },
    };
    const spy = jest.spyOn(fs, 'rmdirSync').mockImplementationOnce(() => { throw new Error('locked'); });
    try {
      const r = await cleanupStale(root, d, { now });
      expect(r.boxes).toBe(0);
      expect(r.dirs).toBe(1);
      expect(r.failed).toBe(2);
    } finally { spy.mockRestore(); }
  });
});

describe('★ 12-19 ディスクの量の上限 (小野さん A 案: 書き続ける台本で C ドライブを埋めない)', () => {
  test('dirUsage はリンクの先へ下りずに大きさと数を数え、上限を超えたら数えるのをやめる', () => {
    const dir = makeWorkDir(root);
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(100));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), Buffer.alloc(50));
    expect(dirUsage(dir)).toEqual({ bytes: 150, entries: 3 });
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `f${i}`), 'x');
    expect(dirUsage(dir, 5).entries).toBe(6);   // 上限 + 1 で止める (何万個でも止まらずに数えない)
  });
  test('走っている間に上限を超えたら箱を名前で止め、diskExceeded を返す', async () => {
    const dir = makeWorkDir(root);
    const calls: string[][] = [];
    let finish: (r: ExecResult) => void = () => {};
    const d: DockerRunner = {
      exec(args) {
        calls.push(args);
        if (args[0] === 'run') return new Promise<ExecResult>((res) => { finish = res; });
        if (args[0] === 'rm') { finish({ ...OK, code: 137 }); return Promise.resolve(OK); }
        return Promise.resolve(OK);
      },
    };
    let n = 0;
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: d, root, limits: { ...DEFAULT_LIMITS, diskPollMs: 5 }, usage: () => (++n >= 3 ? { bytes: 300 * 1024 * 1024, entries: 1 } : { bytes: 0, entries: 0 }) });
    expect(r.diskExceeded).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(calls.filter((c) => c[0] === 'rm').length).toBeGreaterThanOrEqual(1);
  });
  test('数が上限を超えても止める', async () => {
    const dir = makeWorkDir(root);
    let finish: (r: ExecResult) => void = () => {};
    const d: DockerRunner = {
      exec(args) {
        if (args[0] === 'run') return new Promise<ExecResult>((res) => { finish = res; });
        if (args[0] === 'rm') { finish({ ...OK, code: 137 }); return Promise.resolve(OK); }
        return Promise.resolve(OK);
      },
    };
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: d, root, limits: { ...DEFAULT_LIMITS, diskPollMs: 5 }, usage: () => ({ bytes: 0, entries: DEFAULT_LIMITS.diskEntries + 1 }) });
    expect(r.diskExceeded).toBe(true);
  });
  test('上限の中なら止めない', async () => {
    const dir = makeWorkDir(root);
    const r = await runInBox({ code: 'x', workDir: dir, step: 1, docker: fakeDocker(), root, usage: () => ({ bytes: 10, entries: 1 }) });
    expect(r.diskExceeded).toBe(false);
  });
  test('既定の上限は 200MB・2,000 個・1 秒ごと', () => {
    expect(DEFAULT_LIMITS).toMatchObject({ diskBytes: 200 * 1024 * 1024, diskEntries: 2_000, diskPollMs: 1_000 });
  });
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('withShell は止めた訳をモデルに伝え、記録に残す', async () => {
    const dir = makeWorkDir(root);
    let finish: (r: ExecResult) => void = () => {};
    const d: DockerRunner = {
      exec(args) {
        if (args[0] === 'run') return new Promise<ExecResult>((res) => { finish = res; });
        if (args[0] === 'rm') { finish({ ...OK, code: 137 }); return Promise.resolve(OK); }
        return Promise.resolve(OK);
      },
    };
    const log: ShellLogEntry[] = [];
    let n = 0;   // 始める前は空・走っている間に大きくなる
    const b = withShell(base, { workDir: dir, docker: d, root, limits: { ...DEFAULT_LIMITS, diskPollMs: 5 }, usage: () => (++n > 1 ? { bytes: 999 * 1024 * 1024, entries: 1 } : { bytes: 0, entries: 0 }), log: (e) => log.push(e) });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/作業フォルダが上限.*200MB.*止めました/);
    expect(log[0].diskExceeded).toBe(true);
  });
  test('始める前にもう上限を超えていたら、箱を立てない', async () => {
    const dir = makeWorkDir(root);
    const d = fakeDocker();
    const b = withShell(base, { workDir: dir, docker: d, root, usage: () => ({ bytes: 999 * 1024 * 1024, entries: 1 }) });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/作業フォルダがもう上限/);
    expect(d.calls.filter((c) => c.args[0] === 'run')).toHaveLength(0);
  });
});

describe('★ 12-19 icaclsArgs: Windows では置き場の権限を本人・SYSTEM・管理者だけにする (受け継いだ CodexSandboxUsers の読みを外す)', () => {
  test('受け継ぎを切り、3 者だけに全権', () => {
    expect(icaclsArgs('C:/x/work', 'user')).toEqual(['C:/x/work', '/inheritance:r', '/grant:r', 'user:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
  });
});
