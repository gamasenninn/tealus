/**
 * LH 12-19 (小野さん「シェル用のサンドボックスの構築」、docs/18 §4.8) — ③ の Python を Docker の箱で 1 回ずつ動かす。
 * ★ 柵は 12-15 に手元で 9 項目確かめた形をそのまま使う。ここではハーネス側の間違い (違う置き場を渡す・箱を消し忘れる・
 *   鍵を渡す・リンクをたどる・大きなファイルを C に取り出す) をテストで固定する (§4.8「ハーネス自身の間違い → テストで固定する」)。
 *   実際の Docker で柵が効くかは lhShellBoxDocker の試し
 * ★ 12-19 A 案: /work はこの PC のフォルダでなく、依頼ごとのメモリの volume (200MB・2,000 個)。番の箱がそれを付けておく
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  boxArgs, volumeArgs, holderArgs, runInBox, makeWorkDir, removeWorkDir, newWorkspace, openWorkspace, closeWorkspace, inspectWork, workFull, copyOutputs,
  cleanupStale, withShell, wantedKinds, wantsFormula, claimedButMissing, missingFilesNote, SPEC_FOR_TEST,
  icaclsArgs, boxCreatedMs, workRoot, shellLogPath, harnessRoot, DEFAULT_LIMITS, BOX_PREFIX, BOX_LABEL, VOLUME_PREFIX, HOLD_SECONDS, keepWorkspace, rememberOutputs, RENEW_AFTER_MS,
  type DockerRunner, type ExecResult, type ShellLogEntry, type ShellState, type Workspace,
} from '../../src/lh/shellBox.mts';
import type { Bridge } from '../../src/lh/toolBridge.mts';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'lhbox-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const OK: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false };
type Call = { args: string[]; input?: string };
/** volume inspect の答え (置き場がメモリのまま在る) */
const TMPFS: ExecResult = { ...OK, stdout: 'tmpfs' };
type Info = { files: Array<[string, number]>; top: number; free: number; ifree: number; formulas?: Record<string, number> };
const ROOMY: Info = { files: [], top: 0, free: 100 * 1024 * 1024, ifree: 1_000 };
/**
 * 呼ばれた docker の引数を覚えて、決めた答えを返す偽物。
 * run (台本の箱) は answer・rm は rm・exec (/work を数える) は info・cp は info の大きさのファイルを書く
 */
function fakeDocker(answer: Partial<ExecResult> = {}, rm: Partial<ExecResult> | Error = { code: 1, stderr: 'Error: No such container: x' }, info: Info | (() => Info) = ROOMY): DockerRunner & { calls: Call[] } {
  const calls: Call[] = [];
  const now = () => (typeof info === 'function' ? info() : info);
  return {
    calls,
    async exec(args, opts) {
      calls.push({ args, input: opts?.input });
      if (args[0] === 'run' && args[1] === '-d') return { ...OK, stdout: 'holder-id\n' };
      if (args[0] === 'run') return { ...OK, stdout: 'ok\n', ...answer };
      if (args[0] === 'rm') { if (rm instanceof Error) throw rm; return { ...OK, ...rm }; }
      if (args[0] === 'volume' && args[1] === 'inspect') return { ...OK, stdout: 'tmpfs\n' };
      if (args[0] === 'exec') return { ...OK, stdout: JSON.stringify(now()) };
      if (args[0] === 'cp') {
        const name = args[1].replace(/^.*:\/work\//, '');
        const f = now().files.find(([n]) => n === name);
        if (!f) return { ...OK, code: 1, stderr: 'Could not find the file' };
        fs.writeFileSync(args[2], Buffer.alloc(f[1]));
        return OK;
      }
      return OK;
    },
  };
}
const runCall = (d: { calls: Call[] }) => d.calls.find((c) => c.args[0] === 'run' && c.args[1] !== '-d')!;
const nameOf = (c: Call) => c.args[c.args.indexOf('--name') + 1];
/** 開いた (つもりの) 置き場 */
function opened(): Workspace { const ws = newWorkspace(root); ws.opened = true; return ws; }

describe('boxArgs: 12-15 に効いた柵 (引数の全体を固定する。--network host や 2 つ目の -v が足されたら落ちる)', () => {
  test('全体', () => {
    expect(boxArgs({ name: 'lh-box-1-abc-1', volume: 'lh-work-1-abc', image: 'tealus-lh-box:1', limits: DEFAULT_LIMITS })).toEqual([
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
      '-v', 'lh-work-1-abc:/work',
      '-w', '/work',
      'tealus-lh-box:1',
      'timeout', '-k', '5', '60',
      'python3', '-',
    ]);
  });
  test('★ 12-19 A 案: 置き場はメモリ (tmpfs) で大きさと数に上限・番の箱も同じ柵で sleep だけ', () => {
    expect(volumeArgs('lh-work-1-abc', DEFAULT_LIMITS)).toEqual([
      'volume', 'create', '--driver', 'local', '--label', BOX_LABEL,
      '--opt', 'type=tmpfs', '--opt', 'device=tmpfs',
      '--opt', `o=size=${200 * 1024 * 1024},nr_inodes=2000,uid=1000,gid=1000,mode=0700`,
      'lh-work-1-abc',
    ]);
    expect(holderArgs({ name: 'lh-box-1-abc-hold', volume: 'lh-work-1-abc', image: 'tealus-lh-box:1' })).toEqual([
      'run', '-d', '--rm', '--name', 'lh-box-1-abc-hold',
      '--label', BOX_LABEL,
      '--pull', 'never',
      '--network', 'none',
      '--user', '1000:1000',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--read-only',
      '--memory', '64m',
      '--memory-swap', '64m',
      '--cpus', '0.5',
      '--pids-limit', '16',
      '-v', 'lh-work-1-abc:/work',
      'tealus-lh-box:1',
      'sleep', String(HOLD_SECONDS),
    ]);
    expect(HOLD_SECONDS).toBe(1800);   // 起動時の掃除の 30 分と同じ
  });
});

describe('runInBox', () => {
  test('台本は標準入力で渡し、置き場の volume を /work に付け、終わったら名前で消す', async () => {
    const ws = opened();
    const d = fakeDocker();
    const r = await runInBox({ code: 'print("ok")', ws, step: 1, docker: d });
    expect(runCall(d).input).toBe('print("ok")');
    expect(runCall(d).args).toContain(`${ws.volume}:/work`);
    expect(fs.readdirSync(ws.dir)).toEqual([]);   // この PC のフォルダには何も書かない
    expect(r).toMatchObject({ exitCode: 0, stdout: 'ok\n', removeFailed: false });
    const name = nameOf(runCall(d));
    expect(name.startsWith(BOX_PREFIX)).toBe(true);
    expect(d.calls.map((c) => c.args)).toContainEqual(['rm', '-f', name]);
    expect(r.name).toBe(name);
  });
  test('箱の中の timeout (124) で早く終わったら、時間切れにしない (台本が自分で 124 で終わった)', async () => {
    const r = await runInBox({ code: 'x', ws: opened(), step: 1, docker: fakeDocker({ code: 124 }) });
    expect(r.timedOut).toBe(false);
  });
  test('外の時間切れでも名前で消し、時間切れと返す', async () => {
    const d = fakeDocker({ code: null, timedOut: true });
    const r = await runInBox({ code: 'while True: pass', ws: opened(), step: 2, docker: d });
    expect(r.timedOut).toBe(true);
    expect(d.calls.some((c) => c.args[0] === 'rm' && c.args[2] === r.name)).toBe(true);
  });
  test('docker が投げても名前で消す', async () => {
    const calls: string[][] = [];
    const d: DockerRunner = { async exec(args) { calls.push(args); if (args[1] === 'inspect') return TMPFS; if (args[0] === 'run') throw new Error('spawn docker ENOENT'); return OK; } };
    await expect(runInBox({ code: 'x', ws: opened(), step: 1, docker: d })).rejects.toThrow('ENOENT');
    expect(calls.some((c) => c[0] === 'rm')).toBe(true);
  });
  test('★ 消すのに失敗したら 1 回やり直し、それでもだめなら removeFailed (監査 1 周目の 5)', async () => {
    const d = fakeDocker({}, { code: 1, stderr: 'Error response from daemon: timeout' });
    const r = await runInBox({ code: 'x', ws: opened(), step: 1, docker: d });
    expect(r.removeFailed).toBe(true);
    expect(d.calls.filter((c) => c.args[0] === 'rm').length).toBeGreaterThanOrEqual(2);
  });
  test('消す docker が投げても removeFailed', async () => {
    const r = await runInBox({ code: 'x', ws: opened(), step: 1, docker: fakeDocker({}, new Error('hang')) });
    expect(r.removeFailed).toBe(true);
  });
  test('1 回ごとに違う名前・名前から作った時刻が読める', async () => {
    const ws = opened();
    const d = fakeDocker();
    const a = await runInBox({ code: 'x', ws, step: 1, docker: d });
    const b = await runInBox({ code: 'x', ws, step: 2, docker: d });
    expect(a.name).not.toBe(b.name);
    expect(Math.abs((boxCreatedMs(a.name) ?? 0) - Date.now())).toBeLessThan(5_000);
  });
  test('置き場が開いていなければ動かさない (ハーネスの間違いを止める)', async () => {
    const d = fakeDocker();
    await expect(runInBox({ code: 'x', ws: newWorkspace(root), step: 1, docker: d })).rejects.toThrow(/置き場が開いていない/);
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
  test('newWorkspace は Docker に触らず、名前に作った時刻を入れる (掃除が古い物を選べる)', () => {
    const ws = newWorkspace(root);
    expect(ws.opened).toBe(false);
    expect(ws.volume.startsWith(VOLUME_PREFIX)).toBe(true);
    expect(ws.holder.startsWith(BOX_PREFIX)).toBe(true);
    expect(Math.abs((boxCreatedMs(ws.volume) ?? 0) - Date.now())).toBeLessThan(5_000);
    expect(Math.abs((boxCreatedMs(ws.holder) ?? 0) - Date.now())).toBeLessThan(5_000);
    expect(path.dirname(ws.dir)).toBe(root);
  });
  test('openWorkspace は置き場と番の箱を立てる (2 回目は何もしない)', async () => {
    const ws = newWorkspace(root);
    const d = fakeDocker();
    await openWorkspace(ws, { docker: d });
    await openWorkspace(ws, { docker: d });
    expect(ws.opened).toBe(true);
    expect(d.calls.map((c) => c.args)).toEqual([volumeArgs(ws.volume, DEFAULT_LIMITS), holderArgs({ name: ws.holder, volume: ws.volume, image: 'tealus-lh-box:1' })]);
  });
  test('★ 監査の任意 5: 置き場を作るのに失敗・時間切れでも、出来ているかもしれない置き場を消してから投げる', async () => {
    const ws = newWorkspace(root);
    const calls: string[][] = [];
    const d: DockerRunner = { async exec(args) { calls.push(args); return args[1] === 'create' ? { ...OK, code: null, timedOut: true } : OK; } };
    await expect(openWorkspace(ws, { docker: d })).rejects.toThrow(/置き場を作れません: 時間切れ/);
    expect(calls).toContainEqual(['volume', 'rm', ws.volume]);
    expect(calls.some((c) => c[0] === 'run')).toBe(false);
  });
  test('★ 監査の任意 4: 置き場がメモリのまま在ることを毎回見て、無い・違えば箱を立てない (Docker が上限なしの volume を作らない)', async () => {
    for (const vi of [{ ...OK, code: 1, stderr: 'no such volume' }, { ...OK, stdout: '' }, { ...OK, stdout: 'ext4' }]) {
      const calls: string[][] = [];
      const d: DockerRunner = { async exec(args) { calls.push(args); return args[1] === 'inspect' ? vi : OK; } };
      const ws = opened();
      await expect(runInBox({ code: 'x', ws, step: 1, docker: d })).rejects.toThrow(/メモリのまま在りません/);
      expect(calls).toEqual([['volume', 'inspect', '--format', '{{index .Options "type"}}', ws.volume]]);
    }
  });
  test('★ 2 周目の任意 A: 名前の時刻とフォルダの時刻は開いたときに付け直す (依頼の途中で掃除に「古い」と消されない)', async () => {
    const start = Date.now() - 40 * 60_000;
    const ws = newWorkspace(root, start);
    expect(boxCreatedMs(ws.volume)).toBe(Math.floor(start / 1000) * 1000);
    removeWorkDir(ws.dir, root);   // 依頼の途中で掃除がフォルダを消した
    const now = Date.now();
    await openWorkspace(ws, { docker: fakeDocker(), now });
    expect(Math.abs((boxCreatedMs(ws.volume) ?? 0) - now)).toBeLessThan(2_000);
    expect(ws.holder.startsWith(`${BOX_PREFIX}${ws.id}`)).toBe(true);
    expect(fs.existsSync(ws.dir)).toBe(true);
    const r = await cleanupStale(root, null, { now: now + 60_000 });
    expect(r.dirs).toBe(0);
    expect(fs.existsSync(ws.dir)).toBe(true);
  });
  test('番の箱を立てられなければ、作りかけの置き場を消して投げる', async () => {
    const ws = newWorkspace(root);
    const calls: string[][] = [];
    const d: DockerRunner = { async exec(args) { calls.push(args); if (args[0] === 'run') return { ...OK, code: 125, stderr: 'no image' }; return OK; } };
    await expect(openWorkspace(ws, { docker: d })).rejects.toThrow(/番の箱/);
    expect(ws.opened).toBe(false);
    expect(calls).toContainEqual(['volume', 'rm', ws.volume]);
  });
  test('置き場を作れなければ投げる (番の箱は立てない)', async () => {
    const ws = newWorkspace(root);
    const d: DockerRunner & { calls: Call[] } = { calls: [], async exec(args) { this.calls.push({ args }); return { ...OK, code: 1, stderr: 'daemon down' }; } };
    await expect(openWorkspace(ws, { docker: d })).rejects.toThrow(/置き場を作れません/);
    expect(d.calls.some((c) => c.args[0] === 'run')).toBe(false);
  });
  test('closeWorkspace は番の箱・置き場・フォルダを消す。開いていなければ Docker に触らない', async () => {
    const ws = opened();
    const d = fakeDocker({}, OK);
    expect(await closeWorkspace(ws, { docker: d, root })).toBe(true);
    expect(d.calls.map((c) => c.args)).toEqual([['rm', '-f', ws.holder], ['volume', 'rm', ws.volume]]);
    expect(fs.existsSync(ws.dir)).toBe(false);
    const ws2 = newWorkspace(root);
    const d2 = fakeDocker();
    expect(await closeWorkspace(ws2, { docker: d2, root })).toBe(true);
    expect(d2.calls).toHaveLength(0);
    expect(fs.existsSync(ws2.dir)).toBe(false);
  });
  test('closeWorkspace は置き場を消せなければ false (フォルダは消す)', async () => {
    const ws = opened();
    const d: DockerRunner = { async exec(args) { return args[0] === 'volume' ? { ...OK, code: 1, stderr: 'volume is in use' } : OK; } };
    expect(await closeWorkspace(ws, { docker: d, root })).toBe(false);
    expect(fs.existsSync(ws.dir)).toBe(false);
  });
  test('inspectWork は番の箱の中で -I (台本が置いた json.py を読まない)・-w / で数える', async () => {
    const ws = opened();
    const d = fakeDocker({}, undefined, { ...ROOMY, files: [['a.xlsx', 3]] });
    expect(await inspectWork(ws, d)).toMatchObject({ files: [['a.xlsx', 3]] });
    expect(d.calls[0].args).toEqual(['exec', '-i', '-w', '/', ws.holder, 'python3', '-I', '-']);
    expect(d.calls[0].input).toMatch(/follow_symlinks=False/);
  });
  test('inspectWork は読めない・途中で切れた・形の違う答えで null', async () => {
    const ws = opened();
    const bad = (r: Partial<ExecResult>): DockerRunner => ({ async exec() { return { ...OK, ...r }; } });
    expect(await inspectWork(ws, bad({ code: 1 }))).toBeNull();
    expect(await inspectWork(ws, bad({ stdout: '{"files":[]', truncated: true }))).toBeNull();
    expect(await inspectWork(ws, bad({ stdout: '{"files":"x","free":1,"ifree":1}' }))).toBeNull();
    expect(await inspectWork(newWorkspace(root), fakeDocker())).toBeNull();
  });
  test('workFull は残りが 1MB 未満か、数の残りが 0', () => {
    expect(workFull(ROOMY)).toBe(false);
    expect(workFull({ ...ROOMY, free: 1024 })).toBe(true);
    expect(workFull({ ...ROOMY, ifree: 0 })).toBe(true);
    expect(workFull(null)).toBe(false);
  });
});

describe('copyOutputs: 出来たファイルを取り出す (★ 取り出す前に箱の中で大きさを見る。docker cp は穴のあるファイルを実体にして C に書く)', () => {
  test('数と大きさに上限・大きすぎる物は cp しない', async () => {
    const ws = opened();
    const d = fakeDocker({}, undefined, { ...ROOMY, files: [['big.bin', 3 * 1024 ** 3], ['売上.xlsx', 10]] });
    const r = await copyOutputs(ws, d, { maxFiles: 5, maxBytes: 100 });
    expect(r.files.map((f) => f.name)).toEqual(['売上.xlsx']);
    expect(r.files[0].data.length).toBe(10);
    expect(r.skipped).toEqual(['big.bin (大きすぎる)']);
    expect(d.calls.filter((c) => c.args[0] === 'cp').map((c) => c.args[1])).toEqual([`${ws.holder}:/work/売上.xlsx`]);
  });
  test('数の上限を超えた分は skipped', async () => {
    const ws = opened();
    const r = await copyOutputs(ws, fakeDocker({}, undefined, { ...ROOMY, files: [['a.txt', 1], ['b.txt', 1], ['c.txt', 1]] }), { maxFiles: 2, maxBytes: 100 });
    expect(r.files).toHaveLength(2);
    expect(r.skipped).toEqual(['c.txt (数の上限)']);
  });
  test('Windows で作れない名前・まぎらわしい名前は取り出さない', async () => {
    const ws = opened();
    // ★ 監査の任意 2・9: \ ・.. ・. 始まり・COM0・CONIN$・上付きの数字・字の向きを変える字・見えない字
    const ch = (n: number) => String.fromCodePoint(n);   // 見えない字はそのまま書かない (エディタが黙って落とす)
    const names = ['con.txt', 'a:b.txt', 'x.', 'y ', 'nul', 'COM1.csv', `a${ch(92)}b.txt`, '..', '.x', 'COM0', 'conin$', 'CONOUT$.txt', `COM${ch(0xb9)}.txt`, `lpt${ch(0xb2)}`, `${ch(0x202e)}gnp.exe`, `a${ch(0x200b)}b.png`, `${ch(0x2066)}x${ch(0x2069)}.csv`, `a${ch(0xad)}b.txt`, `a${ch(0x2028)}b.txt`, `a${ch(0x7f)}b.txt`, `a${ch(0x85)}b.txt`, `a${ch(0x61c)}b.txt`, `a${ch(0xd800)}b.txt`, 'ok.csv'];
    const d = fakeDocker({}, undefined, { ...ROOMY, files: names.map((n) => [n, 1] as [string, number]) });
    const r = await copyOutputs(ws, d);
    expect(r.files.map((f) => f.name)).toEqual(['ok.csv']);
    expect(r.skipped).toHaveLength(names.length - 1);
    expect(d.calls.filter((c) => c.args[0] === 'cp')).toHaveLength(1);
  });
  test('ふつうの日本語・空白入り・- で始まる・長い (80 字、Linux の 255 バイトの内) 名前は取り出す', async () => {
    const ws = opened();
    const ch = (n: number) => String.fromCodePoint(n);
    // ★ 2 周目の任意 B: 対になった絵文字・「𠮷」・つなぎ絵文字 (U+200D) は通す
    const names = ['売上 まとめ.xlsx', '-rf.txt', `${'あ'.repeat(80)}.png`, `売上${ch(0x1f4ca)}.xlsx`, `${ch(0x20bb7)}野.xlsx`, `${ch(0x1f468)}${ch(0x200d)}${ch(0x1f469)}.png`];
    const r = await copyOutputs(ws, fakeDocker({}, undefined, { ...ROOMY, files: names.map((n) => [n, 1] as [string, number]) }), { maxFiles: 10 });
    expect(r.files.map((f) => f.name)).toEqual(names);
  });
  test('★ 取り出した後も大きさを見る (数えた後に変わっていたら出さず、消す)', async () => {
    const ws = opened();
    const d: DockerRunner = {
      async exec(args) {
        if (args[0] === 'exec') return { ...OK, stdout: JSON.stringify({ ...ROOMY, files: [['a.png', 10]] }) };
        if (args[0] === 'cp') { fs.writeFileSync(args[2], Buffer.alloc(500)); return OK; }
        return OK;
      },
    };
    const r = await copyOutputs(ws, d, { maxFiles: 5, maxBytes: 100 });
    expect(r.files).toEqual([]);
    expect(r.skipped).toEqual(['a.png (取り出せない)']);
    expect(fs.readdirSync(ws.dir)).toEqual([]);
  });
  test('cp に失敗した物は出さない・/work を読めなければ何も出さない', async () => {
    const ws = opened();
    const d: DockerRunner = {
      async exec(args) {
        if (args[0] === 'exec') return { ...OK, stdout: JSON.stringify({ ...ROOMY, files: [['a.png', 10]] }) };
        return { ...OK, code: 1, stderr: 'boom' };
      },
    };
    expect(await copyOutputs(ws, d)).toEqual({ files: [], skipped: ['a.png (取り出せない)'] });
    expect(await copyOutputs(ws, { async exec() { return { ...OK, code: 1 }; } })).toEqual({ files: [], skipped: ['(/work を読めなかったので、ファイルは出しません)'] });
  });
});

describe('cleanupStale: 落ちた後に残った箱・置き場・フォルダを起動時に消す (★ 古い物だけ。監査 1 周目の 4)', () => {
  const now = Date.now();
  const oldSec = Math.floor((now - 3600_000) / 1000);
  const newSec = Math.floor((now - 60_000) / 1000);
  const oldName = `${BOX_PREFIX}${oldSec}-aaaa-1`;
  const newName = `${BOX_PREFIX}${newSec}-bbbb-1`;
  test('30 分より古い箱・置き場・フォルダだけ消す (走っている便・CLI の物は残す)。置き場は箱の後', async () => {
    const oldDir = makeWorkDir(root);
    const newDir = makeWorkDir(root);
    const t = new Date(now - 3600_000);
    fs.utimesSync(oldDir, t, t);
    const calls: string[][] = [];
    const d: DockerRunner = {
      async exec(args) {
        calls.push(args);
        if (args[0] === 'ps') return { ...OK, stdout: `${oldName}\n${newName}\nother-box\n` };
        if (args[0] === 'volume' && args[1] === 'ls') return { ...OK, stdout: `${VOLUME_PREFIX}${oldSec}-aaaa\n${VOLUME_PREFIX}${newSec}-bbbb\nsomeone-else\n` };
        return OK;
      },
    };
    const r = await cleanupStale(root, d, { now });
    expect(calls[0]).toEqual(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}']);
    expect(calls).toContainEqual(['rm', '-f', oldName]);
    expect(calls).toContainEqual(['volume', 'ls', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Name}}']);
    expect(calls).toContainEqual(['volume', 'rm', `${VOLUME_PREFIX}${oldSec}-aaaa`]);
    expect(calls.findIndex((c) => c[0] === 'volume' && c[1] === 'rm')).toBeGreaterThan(calls.findIndex((c) => c[0] === 'rm'));
    expect(calls.filter((c) => c[0] === 'volume' && c[1] === 'rm')).toHaveLength(1);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(newDir)).toBe(true);
    expect(r).toEqual({ boxes: 1, volumes: 1, dirs: 1, failed: 0 });
  });
  test('docker を渡さなければフォルダだけ (スイッチが切れていても部屋のデータ入りのフォルダは消す)', async () => {
    const oldDir = makeWorkDir(root);
    const t = new Date(now - 3600_000);
    fs.utimesSync(oldDir, t, t);
    expect(await cleanupStale(root, null, { now })).toEqual({ boxes: 0, volumes: 0, dirs: 1, failed: 0 });
  });
  test('root が無くても落ちない', async () => {
    await expect(cleanupStale(path.join(root, 'none'), fakeDocker())).resolves.toEqual({ boxes: 0, volumes: 0, dirs: 0, failed: 0 });
  });
  test('boxCreatedMs は読めない名前で null', () => {
    expect(boxCreatedMs('other')).toBeNull();
    expect(boxCreatedMs(`${BOX_PREFIX}1766000000-ab-1`)).toBe(1766000000_000);
    expect(boxCreatedMs(`${VOLUME_PREFIX}1766000000-ab`)).toBe(1766000000_000);
  });
});

describe('withShell: ③ の道具 run_python', () => {
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('道具を 1 つ足し、ほかの道具は元の橋へ', async () => {
    const d = fakeDocker();
    const b = withShell(base, { ws: newWorkspace(root), docker: d });
    expect(b.specs.map((s) => s.function.name)).toEqual(['run_python']);
    expect(await b.call('list_rooms', {})).toBe('base');
    expect(d.calls).toHaveLength(0);   // 道具を使わなければ置き場を作らない
  });
  test('最初の 1 回で置き場を開き、結果に終わり方・出力・/work のファイルを返し、記録に全文を残し、回数を数える', async () => {
    const ws = newWorkspace(root);
    const log: ShellLogEntry[] = [];
    const state: ShellState = { ran: 0, removeFailed: false };
    const d = fakeDocker({ stdout: 'done\n', stderr: 'warn\n' }, undefined, { ...ROOMY, files: [['out.png', 3]] });
    const b = withShell(base, { ws, docker: d, log: (e) => log.push(e), state });
    const out = await b.call('run_python', { code: 'print("done")' });
    expect(ws.opened).toBe(true);
    expect(d.calls[0].args[0]).toBe('volume');
    expect(out).toMatch(/終了コード: 0/);
    expect(out).toMatch(/done/);
    expect(out).toMatch(/warn/);
    expect(out).toMatch(/out\.png \(3 バイト\)/);
    expect(out).not.toMatch(/一杯/);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ code: 'print("done")', exitCode: 0, stdoutChars: 5, stderrChars: 5, timedOut: false, removeFailed: false, workFull: false });
    expect(state.ran).toBe(1);
    await b.call('run_python', { code: 'x' });
    expect(d.calls.filter((c) => c.args[0] === 'volume' && c.args[1] === 'create')).toHaveLength(1);   // 2 回目は開き直さない
  });
  test('置き場を作れなければエラーの文を返し、数えない (投げない)', async () => {
    const state: ShellState = { ran: 0, removeFailed: false };
    const d: DockerRunner = { async exec() { return { ...OK, code: 1, stderr: 'daemon down' }; } };
    const b = withShell(base, { ws: newWorkspace(root), docker: d, state });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/作業の置き場を作れませんでした.*daemon down/);
    expect(state.ran).toBe(0);
  });
  test('時間切れはそう伝える', async () => {
    const b = withShell(base, { ws: newWorkspace(root), docker: fakeDocker({ code: null, timedOut: true }) });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/時間切れ/);
  });
  test('★ 箱を消せなかったら印を付け、その依頼ではもう動かさない', async () => {
    const state: ShellState = { ran: 0, removeFailed: false };
    const d = fakeDocker({}, { code: 1, stderr: 'daemon timeout' });
    const b = withShell(base, { ws: newWorkspace(root), docker: d, state });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/箱を止められませんでした/);
    expect(state.removeFailed).toBe(true);
    const before = d.calls.length;
    expect(await b.call('run_python', { code: 'y' })).toMatch(/もう箱を動かしません/);
    expect(d.calls.length).toBe(before);
  });
  test('code が空なら動かさない', async () => {
    const d = fakeDocker();
    const b = withShell(base, { ws: newWorkspace(root), docker: d });
    expect(await b.call('run_python', {})).toMatch(/エラー/);
    expect(d.calls).toHaveLength(0);
  });
  test('docker が無いときはエラーの文を返す (投げない)', async () => {
    const d: DockerRunner = { async exec(args) { if (args[1] === 'inspect') return TMPFS; if (args[0] === 'run' && args[1] !== '-d') throw new Error('spawn docker ENOENT'); return OK; } };
    const b = withShell(base, { ws: newWorkspace(root), docker: d });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/エラー.*ENOENT/);
  });
  test('説明に式の書き方がある (pandas の to_excel は値になる。CLI の試しで 3/3 合計が値だった)', () => {
    expect(withShell(base, { ws: newWorkspace(root) }).specs[0].function.description).toMatch(/=SUM/);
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
    const b = withShell(base, { ws: newWorkspace(root), docker: fakeDocker({}, undefined, { ...ROOMY, files: [['g.png', 1]] }), wanted: ['xlsx', 'png'] });
    const out = await b.call('run_python', { code: 'x' });
    expect(out).toMatch(/依頼にある xlsx のファイルがまだ \/work にありません/);
    expect(out).not.toMatch(/png のファイルがまだ/);
  });
  test('揃っていれば何も足さない', async () => {
    const b = withShell(base, { ws: newWorkspace(root), docker: fakeDocker({}, undefined, { ...ROOMY, files: [['a.xlsx', 1]] }), wanted: ['xlsx'] });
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
    const r = await runInBox({ code: 'x', ws: opened(), step: 1, docker: fakeDocker({ code: 137 }) });
    expect(r.timedOut).toBe(false);
    const b = withShell(base, { ws: newWorkspace(root), docker: fakeDocker({ code: 137 }) });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/137.*メモリの上限/);
  });
  test('上限の秒まで走った 124 は時間切れ', async () => {
    let t = 0;
    const r = await runInBox({ code: 'x', ws: opened(), step: 1, docker: fakeDocker({ code: 124 }), now: () => (t += 61_000) });
    expect(r.timedOut).toBe(true);
  });
  test('docker が投げて消すのにも失敗したら、その依頼ではもう動かさない', async () => {
    const state: ShellState = { ran: 0, removeFailed: false };
    const d: DockerRunner = {
      async exec(args) {
        if (args[1] === 'inspect') return TMPFS;
        if (args[0] === 'volume' || (args[0] === 'run' && args[1] === '-d')) return OK;
        if (args[0] === 'run') throw new Error('kill failed');
        return { ...OK, code: 1, stderr: 'daemon' };
      },
    };
    const b = withShell(base, { ws: newWorkspace(root), docker: d, state });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/エラー/);
    expect(state.removeFailed).toBe(true);
  });
  test(`1 便で動かすのは ${8} 回まで`, async () => {
    const d = fakeDocker();
    const b = withShell(base, { ws: newWorkspace(root), docker: d });
    for (let i = 0; i < 8; i++) await b.call('run_python', { code: 'x' });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/もう 8 回/);
    expect(d.calls.filter((c) => c.args[0] === 'run' && c.args[1] !== '-d')).toHaveLength(8);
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
    const sec = Math.floor((now - 3600_000) / 1000);
    const d: DockerRunner = {
      async exec(args) {
        if (args[0] === 'ps') return { ...OK, stdout: `${BOX_PREFIX}${sec}-aa-1\n` };
        if (args[0] === 'volume' && args[1] === 'ls') return { ...OK, stdout: `${VOLUME_PREFIX}${sec}-aa\n` };
        return { ...OK, code: 1, stderr: 'daemon' };
      },
    };
    const spy = jest.spyOn(fs, 'rmdirSync').mockImplementationOnce(() => { throw new Error('locked'); });
    try {
      const r = await cleanupStale(root, d, { now });
      expect(r.boxes).toBe(0);
      expect(r.volumes).toBe(0);
      expect(r.dirs).toBe(1);
      expect(r.failed).toBe(3);
    } finally { spy.mockRestore(); }
  });
});

describe('★ 12-19 A 案: /work が一杯になったら (大きさと数は Linux が断る。ここはモデルへの知らせ方)', () => {
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('一杯なら「消すか小さく」と伝え、記録に残す。次の回も動かせる (台本で消せる)', async () => {
    const log: ShellLogEntry[] = [];
    const d = fakeDocker({ code: 1, stderr: 'OSError: [Errno 28] No space left on device' }, undefined, { ...ROOMY, free: 0 });
    const b = withShell(base, { ws: newWorkspace(root), docker: d, log: (e) => log.push(e) });
    expect(await b.call('run_python', { code: 'x' })).toMatch(/\/work が一杯です \(200MB・2000 個まで\).*消すか/);
    expect(log[0].workFull).toBe(true);
    expect(await b.call('run_python', { code: 'import os; os.remove("big.bin")' })).toMatch(/終了コード/);
  });
  test('/work を読めなければ「読めませんでした」と書き、足りない種類は言わない', async () => {
    const d: DockerRunner = { async exec(args) { if (args[1] === 'inspect') return TMPFS; return args[0] === 'exec' ? { ...OK, code: 1 } : { ...OK, stdout: 'ok' }; } };
    const out = await withShell(base, { ws: newWorkspace(root), docker: d, wanted: ['xlsx'] }).call('run_python', { code: 'x' });
    expect(out).toMatch(/読めませんでした/);
    expect(out).not.toMatch(/まだ \/work に/);
  });
  test('既定の上限は 200MB・2,000 個', () => {
    expect(DEFAULT_LIMITS).toMatchObject({ diskBytes: 200 * 1024 * 1024, diskEntries: 2_000 });
  });
});

describe('★ 12-19 icaclsArgs: Windows では置き場の権限を本人・SYSTEM・管理者だけにする (受け継いだ CodexSandboxUsers の読みを外す)', () => {
  test('受け継ぎを切り、3 者だけに全権', () => {
    expect(icaclsArgs('C:/x/work', 'user')).toEqual(['C:/x/work', '/inheritance:r', '/grant:r', 'user:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
  });
});

describe("★ 12-19 案 C (小野さん「A,B,C とも」): 「式で」と頼まれたのに xlsx に式が無ければ知らせる (10 問の 4 で Gemma 26B が値だけを書いた)", () => {
  const base: Bridge = { specs: [], refused: [], async call() { return "base"; }, async close() {} };
  test("wantsFormula: 式で・数式・計算式・関数で を拾い、株式会社・方式・形式などは拾わない", () => {
    expect(wantsFormula("小計・消費税・合計は式で")).toBe(true);
    expect(wantsFormula("合計の行は数式にして")).toBe(true);
    expect(wantsFormula("SUM 関数で合計して")).toBe(true);
    expect(wantsFormula("合計は計算式を入れて")).toBe(true);
    expect(wantsFormula("株式会社山田農園の見積を xlsx で")).toBe(false);
    expect(wantsFormula("この方式で作って")).toBe(false);
    expect(wantsFormula("形式を変えて")).toBe(false);
    expect(wantsFormula("株式を売った記録を表に")).toBe(false);
  });
  test("式を頼まれ、xlsx の式が 0 なら作り直しを促す", async () => {
    const d = fakeDocker({}, undefined, { ...ROOMY, files: [["見積.xlsx", 10]], formulas: { "見積.xlsx": 0 } } as Info);
    const out = await withShell(base, { ws: newWorkspace(root), docker: d, wantFormula: true }).call("run_python", { code: "x" });
    expect(out).toMatch(/見積.xlsx に式がありません/);
    expect(out).toMatch(/=SUM/);
  });
  test("式が入っていれば何も言わない・頼まれていなければ見ない・数えられなかった xlsx は黙る", async () => {
    const ok = fakeDocker({}, undefined, { ...ROOMY, files: [["見積.xlsx", 10]], formulas: { "見積.xlsx": 3 } } as Info);
    expect(await withShell(base, { ws: newWorkspace(root), docker: ok, wantFormula: true }).call("run_python", { code: "x" })).not.toMatch(/式がありません/);
    const none = fakeDocker({}, undefined, { ...ROOMY, files: [["見積.xlsx", 10]], formulas: { "見積.xlsx": 0 } } as Info);
    expect(await withShell(base, { ws: newWorkspace(root), docker: none }).call("run_python", { code: "x" })).not.toMatch(/式がありません/);
    const old = fakeDocker({}, undefined, { ...ROOMY, files: [["見積.xlsx", 10]] });
    expect(await withShell(base, { ws: newWorkspace(root), docker: old, wantFormula: true }).call("run_python", { code: "x" })).not.toMatch(/式がありません/);
  });
  test("数える台本は xlsx の中の式 (<f>) を数え、結果に formulas を足す", () => {
    expect(SPEC_FOR_TEST.inspect).toMatch(/zipfile/);
    expect(SPEC_FOR_TEST.inspect).toMatch(/formulas/);
  });
});

describe("★ 12-19 案 A・B: 道具の説明に、足した部品と日本語の字の場所を書く", () => {
  test("Word・PDF・祝日・QR コードの部品と、PDF に使う字のファイル", () => {
    const d = SPEC_FOR_TEST.description;
    for (const p of ["python-docx", "fpdf2", "jpholiday", "qrcode"]) expect(d).toContain(p);
    expect(d).toMatch(/ipaexg.ttf/);
  });
});

describe('★ 12-19 2 周目: PDF の日本語で字が無いと落ちたら、日本語の字の使い方を書き添える (Gemma 26B が Helvetica で落ちて英語に逃げた)', () => {
  const base: Bridge = { specs: [], refused: [], async call() { return 'base'; }, async close() {} };
  test('fpdf2 の「字が無い」のエラーなら add_font の行を足す・ほかのエラーでは足さない', async () => {
    const err = 'fpdf.errors.FPDFUnicodeEncodingException: Character "山" at index 4 in text is outside the range of characters supported by the font used: "helvetica". Please consider using a Unicode font.';
    const d = fakeDocker({ code: 1, stderr: err });
    const out = await withShell(base, { ws: newWorkspace(root), docker: d }).call('run_python', { code: 'x' });
    expect(out).toMatch(/ipaexg/);
    expect(out).toMatch(/英語に/);
    const other = fakeDocker({ code: 1, stderr: 'NameError: name x is not defined' });
    expect(await withShell(base, { ws: newWorkspace(root), docker: other }).call('run_python', { code: 'x' })).not.toMatch(/ipaexg/);
  });
});

describe('★ 12-20 小野さん「A」: 対話の CLI では置き場を会話と同じ長さにする (docs/18 §5.4)', () => {
  const T0 = Date.UTC(2026, 11, 20, 5, 0, 0);
  const runningDocker = (running: string | Error = 'true', newHolder: Partial<ExecResult> = {}) => {
    const calls: string[][] = [];
    const d: DockerRunner = {
      async exec(args) {
        calls.push(args);
        if (args[0] === 'inspect') { if (running instanceof Error) throw running; return { ...OK, stdout: `${running}\n` }; }
        if (args[0] === 'run' && args[1] === '-d') return { ...OK, stdout: 'id\n', ...newHolder };
        return OK;
      },
    };
    return { d, calls };
  };
  const openedAt = (ms: number): Workspace => { const ws = newWorkspace(root, ms); ws.opened = true; return ws; };

  test('開いていない置き場には何もしない (最初の run_python で開く)', async () => {
    const { d, calls } = runningDocker();
    expect(await keepWorkspace(newWorkspace(root), { docker: d, now: T0 })).toBe('idle');
    expect(calls).toEqual([]);
  });

  test('番の箱が 5 分より新しければそのまま', async () => {
    const ws = openedAt(T0);
    const { d, calls } = runningDocker();
    expect(await keepWorkspace(ws, { docker: d, now: T0 + RENEW_AFTER_MS - 1_000 })).toBe('kept');
    expect(calls.some((c) => c[0] === 'run')).toBe(false);
  });

  test('★ 5 分より古ければ、同じ置き場に新しい番の箱を立ててから古い方を消す (名前の時刻も新しく = 起動時の掃除に消されない)', async () => {
    const ws = openedAt(T0);
    const old = ws.holder;
    const volume = ws.volume;
    const { d, calls } = runningDocker();
    const now = T0 + 20 * 60_000;
    expect(await keepWorkspace(ws, { docker: d, now })).toBe('renewed');
    const run = calls.findIndex((c) => c[0] === 'run' && c[1] === '-d');
    const rm = calls.findIndex((c) => c[0] === 'rm' && c.includes(old));
    expect(run).toBeGreaterThanOrEqual(0);
    expect(rm).toBeGreaterThan(run);   // 先に立てる (置き場を付けている箱が途切れない)
    expect(calls[run]).toEqual(holderArgs({ name: ws.holder, volume, image: 'tealus-lh-box:1' }));
    expect(ws.volume).toBe(volume);
    expect(ws.holder).not.toBe(old);
    expect(ws.holder.startsWith(BOX_PREFIX)).toBe(true);
    expect(boxCreatedMs(ws.holder)).toBe(Math.floor(now / 1000) * 1000);
    expect(fs.statSync(ws.dir).mtimeMs).toBeGreaterThanOrEqual(now - 1_000);   // 取り出し先のフォルダも掃除に消されない
  });

  test('新しい番の箱を立てられなければ、古い方を残して続ける (まだ動いている)', async () => {
    const ws = openedAt(T0);
    const old = ws.holder;
    const { d, calls } = runningDocker('true', { code: 1, stderr: 'no space' });
    expect(await keepWorkspace(ws, { docker: d, now: T0 + 10 * 60_000 })).toBe('kept');
    expect(ws.holder).toBe(old);
    expect(calls.some((c) => c[0] === 'rm' && c.includes(old))).toBe(false);
  });

  test('★ 番の箱が終わっていれば (30 分使わなかった) lost = 中身はもう無い', async () => {
    expect(await keepWorkspace(openedAt(T0), { docker: runningDocker('false').d, now: T0 + 40 * 60_000 })).toBe('lost');
    expect(await keepWorkspace(openedAt(T0), { docker: runningDocker(new Error('spawn hang')).d, now: T0 })).toBe('kept');   // ★ 監査 4 周目: 確かめられないだけでは消さない
  });

  test('★ 出したファイルを覚え、変えていなければ次の問いで出し直さない (変えたら出す)', async () => {
    const ws = opened();
    rememberOutputs(ws, [{ name: 'a.xlsx', data: Buffer.alloc(3) }]);
    const d = fakeDocker({}, undefined, { files: [['a.xlsx', 3], ['b.png', 5]], top: 2, free: 1e9, ifree: 1e4 });
    const out = await copyOutputs(ws, d);
    expect(out.files.map((f) => f.name)).toEqual(['b.png']);   // a.xlsx は同じ中身 (0 が 3 バイト)
    const changed = await copyOutputs(ws, fakeDocker({}, undefined, { files: [['a.xlsx', 4]], top: 1, free: 1e9, ifree: 1e4 }));
    expect(changed.files.map((f) => f.name)).toEqual(['a.xlsx']);
  });

  test('★ 箱を止められなかった置き場 (broken) では、もう箱を動かさない', async () => {
    const ws = opened();
    ws.broken = true;
    const d = fakeDocker();
    const b = withShell({ specs: [], call: async () => '' } as unknown as Bridge, { ws, docker: d });
    expect(await b.call('run_python', { code: 'print(1)' })).toMatch(/前の箱を止められなかった/);
    expect(d.calls.some((c) => c.args[0] === 'run')).toBe(false);
  });
});

describe('★ 12-20 スキルの段階 1 の測り: 道具の説明から 2 文を外す形 (docs/18 §4.10)', () => {
  test('外すのは PDF の字・式の 2 文だけ (ほかの説明は残る)。既定は今のまま', async () => {
    expect(SPEC_FOR_TEST.description).toContain('IPAexG');
    expect(SPEC_FOR_TEST.description).toContain('=SUM(B2:B6)');
    expect(SPEC_FOR_TEST.descriptionNoHints).not.toContain('add_font');
    expect(SPEC_FOR_TEST.descriptionNoHints).not.toContain('=SUM(B2:B6)');
    expect(SPEC_FOR_TEST.descriptionNoHints).toContain('グラフの字は最初から日本語の字');
    expect(SPEC_FOR_TEST.descriptionNoHints).toContain('put_file_in_work');
    const base = { specs: [], call: async () => '' } as unknown as Bridge;
    const on = withShell(base, { ws: opened() });
    const off = withShell(base, { ws: opened(), specHints: false });
    expect(on.specs[0].function.description).toBe(SPEC_FOR_TEST.description);
    expect(off.specs[0].function.description).toBe(SPEC_FOR_TEST.descriptionNoHints);
  });
});

describe('★ 12-20 監査 4 周目', () => {
  test('★ 前の問いで出したファイル (変えていない) は kept に返し、答えに名前が出ても「出来ていません」と言わない', async () => {
    const ws = opened();
    rememberOutputs(ws, [{ name: '集計.xlsx', data: Buffer.alloc(3) }]);
    const out = await copyOutputs(ws, fakeDocker({}, undefined, { files: [['集計.xlsx', 3], ['月別.xlsx', 4]], top: 2, free: 1e9, ifree: 1e4 }));
    expect(out.files.map((f) => f.name)).toEqual(['月別.xlsx']);
    expect(out.kept).toEqual(['集計.xlsx']);
    const made = [...out.files.map((f) => f.name), ...(out.kept ?? [])];
    expect(claimedButMissing('集計.xlsx をもとに、月別.xlsx を作りました。', made, ['xlsx'], '別に月別の表も Excel で作って')).toEqual([]);
  });

  test('★ 番の箱を確かめられない (時間切れ・docker が投げた・ほかのエラー) だけでは lost にしない。「無い」「止まっている」だけ lost', async () => {
    const ws = (() => { const w = newWorkspace(root); w.opened = true; return w; })();
    const answer = (r: Partial<ExecResult> | Error): DockerRunner => ({ async exec(args) { if (args[0] === 'inspect') { if (r instanceof Error) throw r; return { ...OK, ...r }; } return OK; } });
    expect(await keepWorkspace(ws, { docker: answer({ code: null, timedOut: true }), now: Date.now() })).toBe('kept');
    expect(await keepWorkspace(ws, { docker: answer(new Error('spawn hang')), now: Date.now() })).toBe('kept');
    expect(await keepWorkspace(ws, { docker: answer({ code: 1, stderr: 'Cannot connect to the Docker daemon' }), now: Date.now() })).toBe('kept');
    expect(await keepWorkspace(ws, { docker: answer({ code: 1, stderr: 'Error: No such object: lh-box-1-hold' }), now: Date.now() })).toBe('lost');
    expect(await keepWorkspace(ws, { docker: answer({ stdout: 'false\n' }), now: Date.now() })).toBe('lost');
  });
});
