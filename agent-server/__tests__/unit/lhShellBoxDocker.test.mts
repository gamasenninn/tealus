/**
 * LH 12-19 シェルの箱の柵を、本物の Docker で確かめる (docs/18 §4.8 の 12-15 の 9 項目)。
 * ★ Docker と箱の中身 (tealus-lh-box:1) が要るので、LH_BOX_DOCKER=1 のときだけ動く (CI では飛ばす)。
 *   動かし方: docker build -t tealus-lh-box:1 lh-box && LH_BOX_DOCKER=1 npm test -- --testPathPattern=lhShellBoxDocker
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInBox, makeWorkDir, removeWorkDir, dirUsage, realDocker, DEFAULT_LIMITS, BOX_LABEL, type DockerRunner } from '../../src/lh/shellBox.mts';

const on = process.env.LH_BOX_DOCKER === '1';
const d = on ? describe : describe.skip;
jest.setTimeout(120_000);

d('本物の Docker で柵が効く', () => {
  let root: string;
  let dir: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.homedir(), '.lhbox-it-'));   // ★ Docker Desktop が渡せるのは利用者のフォルダの下
    dir = makeWorkDir(root);
  });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });
  let step = 0;
  const run = (code: string, limits = DEFAULT_LIMITS) => runInBox({ code, workDir: dir, step: ++step, root, limits });

  test('/work は読み書きでき、箱を消しても残る', async () => {
    const r = await run('open("/work/a.txt","w").write("hi"); print(open("/work/a.txt").read())');
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('hi');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('hi');
  });
  test('ネットにつながらない', async () => {
    const r = await run('import socket\ntry:\n socket.create_connection(("1.1.1.1",53),timeout=3); print("OPEN")\nexcept Exception as e: print("BLOCKED", type(e).__name__)');
    expect(r.stdout).toMatch(/BLOCKED/);
  });
  test('uid 1000 で動き、root になれない', async () => {
    const r = await run('import os; print(os.getuid(), os.geteuid())');
    expect(r.stdout.trim()).toBe('1000 1000');
  });
  test('箱の中は書けない (/work と /tmp だけ)', async () => {
    const r = await run('import os\nfor p in ["/etc/x","/home/box/x","/tmp/x"]:\n try:\n  open(p,"w").write("x"); print(p,"OK")\n except Exception as e: print(p,"NG")');
    expect(r.stdout).toMatch(/\/etc\/x NG/);
    expect(r.stdout).toMatch(/\/home\/box\/x NG/);
    expect(r.stdout).toMatch(/\/tmp\/x OK/);
  });
  test('このマシンのファイルと Docker の口が見えない・鍵の環境変数が無い', async () => {
    const r = await run('import os\nprint(os.path.exists("/var/run/docker.sock"), os.path.exists("/c"), os.path.exists("/mnt/c"))\nprint(" ".join(sorted(os.environ)))');
    expect(r.stdout).toMatch(/False False False/);
    // ★ 箱の中身 (python:3.12-slim) が決めた物と Docker の基本だけ。GPG_KEY は Python の配布の署名の公開鍵の番号で、秘密ではない
    const allowed = new Set(['PATH', 'HOME', 'HOSTNAME', 'LANG', 'GPG_KEY', 'PYTHON_VERSION', 'PYTHON_SHA256', 'MPLCONFIGDIR']);
    const names = r.stdout.trim().split('\n')[1].split(' ');
    expect(names.filter((n) => !allowed.has(n))).toEqual([]);
  });
  test('プロセスの数で止まる', async () => {
    const r = await run('import subprocess\nps=[]\ntry:\n for i in range(200): ps.append(subprocess.Popen(["sleep","5"]))\nexcept Exception as e: print("STOPPED", len(ps))\nelse: print("ALL", len(ps))');
    expect(r.stdout).toMatch(/STOPPED \d+/);
  });
  test('時間の上限 (箱の中の timeout) で打ち切り、箱は残らない。★ 走っている間は同じ絞り込みで見える (絞り込みの間違いで通らないように)', async () => {
    let seen = '';
    const spy: DockerRunner = {
      async exec(args, opts) {
        if (args[0] === 'run') {
          const p = realDocker.exec(args, opts);
          await new Promise((res) => setTimeout(res, 2_500));
          seen = (await realDocker.exec(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}'])).stdout;
          return p;
        }
        return realDocker.exec(args, opts);
      },
    };
    const r = await runInBox({ code: 'import time\nwhile True: time.sleep(1)', workDir: dir, step: ++step, root, limits: { ...DEFAULT_LIMITS, timeoutMs: 5_000 }, docker: spy });
    expect(seen).toContain(r.name);
    expect(r.timedOut).toBe(true);
    expect(r.removeFailed).toBe(false);
    const ps = await realDocker.exec(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}']);
    expect(ps.stdout).not.toContain(r.name);
  });
  test('★ 箱の中から /work にリンクを置いても、次の回でハーネスはこのマシンのファイルを書かない (監査 1 周目の 1)', async () => {
    const target = path.join(root, 'host.txt');
    fs.writeFileSync(target, 'host');
    await run('import os\nos.makedirs("/work/.lh", exist_ok=True)\nfor i in range(1, 40):\n  p=f"/work/.lh/step-{i}.py"\n  if not os.path.lexists(p): os.symlink("/work/../host.txt", p)');
    const r = await run('print("second")');
    expect(r.stdout.trim()).toBe('second');
    expect(fs.readFileSync(target, 'utf8')).toBe('host');
  });
  test('★ 監査 2 周目: 箱の中でフォルダへのリンクを置いても、依頼のフォルダは消せる (外には下りない)', async () => {
    const own = makeWorkDir(root);
    const keep = path.join(root, 'keep.txt');
    fs.writeFileSync(keep, 'k');
    await runInBox({ code: 'import os\nos.symlink("..", "/work/x")\nos.symlink("/etc", "/work/y")\nos.makedirs("/work/d")\nos.symlink("..", "/work/d/z")', workDir: own, step: 1, root });
    removeWorkDir(own, root);
    expect(fs.existsSync(own)).toBe(false);
    expect(fs.readFileSync(keep, 'utf8')).toBe('k');
  });
  test('★ 監査 2 周目: メモリの上限で殺されたら 137 で、時間切れにしない', async () => {
    const r = await run('b = bytearray(900 * 1024 * 1024)\nprint(len(b))');
    expect(r.exitCode).toBe(137);
    expect(r.timedOut).toBe(false);
  });
  test('★ 12-19 書き続ける台本は、作業フォルダの量の上限で止まる (小野さん A 案)', async () => {
    const own = makeWorkDir(root);
    const r = await runInBox({ code: 'import os\nb = os.urandom(8 * 1024 * 1024)\ni = 0\nwhile True:\n  open(f"/work/big{i}.bin", "wb").write(b)\n  i += 1', workDir: own, step: 1, root });
    const u = dirUsage(own);
    console.log(`止まるまで ${(r.ms / 1000).toFixed(1)} 秒・書けた量 ${Math.round(u.bytes / 1024 / 1024)}MB (上限 ${Math.round(DEFAULT_LIMITS.diskBytes / 1024 / 1024)}MB)`);
    expect(r.diskExceeded).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.ms).toBeLessThan(DEFAULT_LIMITS.timeoutMs);
    expect(u.bytes).toBeLessThan(DEFAULT_LIMITS.diskBytes * 3);   // 見張りの 1 秒の間に書ける分だけ越える
    removeWorkDir(own, root);
  });
  test('★ 12-19 小さなファイルを数多く作る台本も止まる', async () => {
    const own = makeWorkDir(root);
    const r = await runInBox({ code: 'i = 0\nwhile True:\n  open(f"/work/s{i}.txt", "w").write("x")\n  i += 1', workDir: own, step: 1, root });
    expect(r.diskExceeded).toBe(true);
    removeWorkDir(own, root);
  });
  test('出力の日本語は塊の境目でも割れない', async () => {
    const r = await run('import sys\nsys.stdout.write("日本語" * 20000)', { ...DEFAULT_LIMITS, maxOutputChars: 100_000 });
    expect(r.stdout.length).toBe(60_000);
    expect(r.stdout).not.toMatch(/�/);
  });
  test('表・グラフ・スライドを作れる (日本語の字つき)', async () => {
    const r = await run([
      'import openpyxl, matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt; from pptx import Presentation',
      'plt.rcParams["font.family"]="IPAexGothic"',
      'wb=openpyxl.Workbook(); ws=wb.active; ws.append(["月","売上"]); ws.append(["1月",100]); ws.append(["合計","=SUM(B2:B2)"]); wb.save("/work/表.xlsx")',
      'plt.bar(["1月"],[100]); plt.title("売上"); plt.savefig("/work/グラフ.png")',
      'p=Presentation(); s=p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text="売上"; p.save("/work/スライド.pptx")',
      'print("done")',
    ].join('\n'));
    expect(r.stderr).not.toMatch(/findfont|Glyph/);
    expect(r.stdout.trim()).toBe('done');
    for (const f of ['表.xlsx', 'グラフ.png', 'スライド.pptx']) expect(fs.statSync(path.join(dir, f)).size).toBeGreaterThan(0);
  });
});
