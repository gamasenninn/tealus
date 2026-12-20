/**
 * LH 12-19 シェルの箱の柵を、本物の Docker で確かめる (docs/18 §4.8 の 12-15 の 9 項目)。
 * ★ Docker と箱の中身 (tealus-lh-box:1) が要るので、LH_BOX_DOCKER=1 のときだけ動く (CI では飛ばす)。
 *   動かし方: docker build -t tealus-lh-box:1 lh-box && LH_BOX_DOCKER=1 npm test -- --testPathPattern=lhShellBoxDocker
 * ★ 12-19 A 案: /work は依頼ごとのメモリの volume (200MB・2,000 個)。番の箱が付けておき、出来たファイルは大きさを見てから取り出す
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runInBox, newWorkspace, openWorkspace, closeWorkspace, inspectWork, workFull, copyOutputs, realDocker, DEFAULT_LIMITS, BOX_LABEL, keepWorkspace, cleanupStale,
  type DockerRunner, type Workspace,
} from '../../src/lh/shellBox.mts';
import { withRoomFiles } from '../../src/lh/roomFiles.mts';

const on = process.env.LH_BOX_DOCKER === '1';
const d = on ? describe : describe.skip;
jest.setTimeout(180_000);

/** C ドライブ (利用者のフォルダのあるドライブ) の空き */
const freeBytes = () => { const s = fs.statfsSync(os.homedir()); return s.bavail * s.bsize; };
const MB = 1024 * 1024;

d('本物の Docker で柵が効く', () => {
  let root: string;
  let ws: Workspace;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.homedir(), '.lhbox-it-'));
    ws = newWorkspace(root);
    await openWorkspace(ws);
  });
  afterAll(async () => {
    await closeWorkspace(ws, { root });
    fs.rmSync(root, { recursive: true, force: true });
  });
  let step = 0;
  const run = (code: string, limits = DEFAULT_LIMITS, w = ws) => runInBox({ code, ws: w, step: ++step, limits });
  /** 自分だけの置き場で試す (一杯にする試しが、ほかの試しの置き場を汚さない) */
  async function own<T>(fn: (w: Workspace) => Promise<T>): Promise<T> {
    const w = newWorkspace(root);
    await openWorkspace(w);
    try { return await fn(w); } finally { expect(await closeWorkspace(w, { root })).toBe(true); }
  }

  test('/work は読み書きでき、箱を作り直しても残る。この PC のフォルダには書かない', async () => {
    const r = await run('open("/work/a.txt","w").write("hi"); print(open("/work/a.txt").read())');
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('hi');
    expect((await run('print(open("/work/a.txt").read())')).stdout.trim()).toBe('hi');
    expect((await inspectWork(ws))?.files).toContainEqual(['a.txt', 2]);
    expect(fs.readdirSync(ws.dir)).toEqual([]);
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
    const r = await run('import os\nfor p in ["/etc/x","/home/box/x","/tmp/x","/work/x"]:\n try:\n  open(p,"w").write("x"); print(p,"OK")\n except Exception as e: print(p,"NG")');
    expect(r.stdout).toMatch(/\/etc\/x NG/);
    expect(r.stdout).toMatch(/\/home\/box\/x NG/);
    expect(r.stdout).toMatch(/\/tmp\/x OK/);
    expect(r.stdout).toMatch(/\/work\/x OK/);
  });
  test('このマシンのファイルと Docker の口が見えない・鍵の環境変数が無い', async () => {
    const r = await run('import os\nprint(os.path.exists("/var/run/docker.sock"), os.path.exists("/c"), os.path.exists("/mnt/c"))\nprint(" ".join(sorted(os.environ)))');
    expect(r.stdout).toMatch(/False False False/);
    // ★ 箱の中身 (python:3.12-slim) が決めた物と Docker の基本だけ。GPG_KEY は Python の配布の署名の公開鍵の番号で、秘密ではない
    const allowed = new Set(['PATH', 'HOME', 'HOSTNAME', 'LANG', 'GPG_KEY', 'PYTHON_VERSION', 'PYTHON_SHA256', 'MPLCONFIGDIR', 'MATPLOTLIBRC']);   // ★ 12-19 案 A: グラフの既定の字の設定ファイルの場所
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
    const r = await runInBox({ code: 'import time\nwhile True: time.sleep(1)', ws, step: ++step, limits: { ...DEFAULT_LIMITS, timeoutMs: 5_000 }, docker: spy });
    expect(seen).toContain(r.name);
    expect(seen).toContain(ws.holder);
    expect(r.timedOut).toBe(true);
    expect(r.removeFailed).toBe(false);
    const ps = await realDocker.exec(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}']);
    expect(ps.stdout).not.toContain(r.name);
  });
  test('★ 監査 2 周目: メモリの上限で殺されたら 137 で、時間切れにしない', async () => {
    const r = await run('b = bytearray(900 * 1024 * 1024)\nprint(len(b))');
    expect(r.exitCode).toBe(137);
    expect(r.timedOut).toBe(false);
  });
  test('★ /work のリンクは取り出さない (箱の中の /etc を部屋に出さない)・リンクがあっても置き場は消せる', async () => {
    await own(async (w) => {
      await run('import os\nos.symlink("/etc/passwd", "/work/leak.txt")\nos.symlink("/etc", "/work/d")\nopen("/work/ok.txt","w").write("ok")', DEFAULT_LIMITS, w);
      const out = await copyOutputs(w);
      expect(out.files.map((f) => f.name)).toEqual(['ok.txt']);
    });
  });
  test('置き場どうしは見えない (別の依頼のファイルを読めない)', async () => {
    await own(async (w) => {
      const r = await run('import os; print(sorted(os.listdir("/work")))', DEFAULT_LIMITS, w);
      expect(r.stdout.trim()).toBe('[]');
    });
  });

  describe('★ 12-19 A 案: /work の量の上限 (fable 監査 905c65d1 の差し戻し 2 件を本物で)', () => {
    test('書き続ける台本は 200MB で「空きがありません」になり、C ドライブは減らない', async () => {
      await own(async (w) => {
        const before = freeBytes();
        const r = await run('import os\nb = os.urandom(8 * 1024 * 1024)\ni = 0\ntry:\n  while True:\n    open(f"/work/big{i}.bin", "wb").write(b)\n    i += 1\nexcept OSError as e:\n  print("STOP", e.errno, i * 8)', DEFAULT_LIMITS, w);
        console.log(`書き続ける: ${r.stdout.trim()}・${(r.ms / 1000).toFixed(1)} 秒・C の空きの差 ${Math.round((before - freeBytes()) / MB)}MB`);
        expect(r.stdout).toMatch(/STOP 28 /);
        expect(workFull(await inspectWork(w))).toBe(true);
        expect(before - freeBytes()).toBeLessThan(100 * MB);   // ほかのプロセスの書き込みの分の余裕
      });
    });
    test('★ 差し戻し 1: 開いたまま名前を消して書き続けても 200MB で止まる', async () => {
      await own(async (w) => {
        const before = freeBytes();
        const r = await run('import os\nf = open("/work/h.bin", "wb")\nos.unlink("/work/h.bin")\nn = 0\ntry:\n  while True:\n    f.write(os.urandom(8 * 1024 * 1024)); f.flush(); n += 8\nexcept OSError as e:\n  print("STOP", e.errno, n)', DEFAULT_LIMITS, w);
        console.log(`開いたまま消す: ${r.stdout.trim()}・C の空きの差 ${Math.round((before - freeBytes()) / MB)}MB`);
        expect(r.stdout).toMatch(/STOP 28 /);
        expect(Number(/STOP 28 (\d+)/.exec(r.stdout)?.[1])).toBeLessThanOrEqual(200);
        expect(before - freeBytes()).toBeLessThan(100 * MB);
      });
    });
    test('★ 差し戻し 2: 一度に 3GB 取っても、中身を書けるのは 200MB まで。取り出しは大きさで断る (C に 3GB を書かない)', async () => {
      await own(async (w) => {
        const before = freeBytes();
        const r = await run('import os\nf = open("/work/t.bin", "wb")\nf.truncate(3 * 2**30)\nf.close()\nprint("SIZE", os.path.getsize("/work/t.bin"))\ng = open("/work/t.bin", "r+b")\nn = 0\ntry:\n  while True:\n    g.write(os.urandom(8 * 1024 * 1024)); g.flush(); n += 8\nexcept OSError as e:\n  print("STOP", e.errno, n)', DEFAULT_LIMITS, w);
        console.log(`一度に取る: ${r.stdout.trim().replace(/\n/g, ' / ')}`);
        expect(r.stdout).toMatch(/STOP 28 /);
        const out = await copyOutputs(w);
        expect(out.files).toEqual([]);
        expect(out.skipped).toEqual(['t.bin (大きすぎる)']);
        expect(fs.readdirSync(w.dir)).toEqual([]);
        expect(before - freeBytes()).toBeLessThan(100 * MB);
      });
    });
    test('小さなファイルを数多く作る台本は 2,000 個ほどで止まる', async () => {
      await own(async (w) => {
        const r = await run('i = 0\ntry:\n  while True:\n    open(f"/work/s{i}.txt", "w").write("x")\n    i += 1\nexcept OSError as e:\n  print("STOP", e.errno, i)', DEFAULT_LIMITS, w);
        console.log(`数多く: ${r.stdout.trim()}`);
        expect(r.stdout).toMatch(/STOP 28 /);
        expect(Number(/STOP 28 (\d+)/.exec(r.stdout)?.[1])).toBeLessThanOrEqual(DEFAULT_LIMITS.diskEntries);
        const info = await inspectWork(w);
        expect(workFull(info)).toBe(true);
        expect(info?.files.length).toBe(200);   // 数えて返すのは 200 個まで (答えが大きくなりすぎない)
      });
    });
    test('一杯になっても、台本で消せば次の回はまた書ける', async () => {
      await own(async (w) => {
        await run('import os\nb = os.urandom(8 * 1024 * 1024)\ntry:\n  for i in range(40): open(f"/work/b{i}.bin", "wb").write(b)\nexcept OSError: pass', DEFAULT_LIMITS, w);
        expect(workFull(await inspectWork(w))).toBe(true);
        const r = await run('import os, glob\nfor p in glob.glob("/work/b*.bin"): os.remove(p)\nopen("/work/ok.txt","w").write("ok")\nprint("ok")', DEFAULT_LIMITS, w);
        expect(r.stdout.trim()).toBe('ok');
        expect(workFull(await inspectWork(w))).toBe(false);
      });
    });
    test('★ 監査の任意 9: /work に json.py・os.py を置かれても、番の箱の中で正しく数える', async () => {
      await own(async (w) => {
        await run('open("/work/json.py","w").write("def dumps(*a, **k): return \'{\\"files\\": [[\\"huge.bin\\", 1]], \\"top\\": 1, \\"free\\": 999999999, \\"ifree\\": 999}\'")\nopen("/work/os.py","w").write("raise SystemExit(0)")\nopen("/work/real.txt","w").write("abc")', DEFAULT_LIMITS, w);
        const info = await inspectWork(w);
        expect(info?.files).toEqual([['json.py', expect.any(Number)], ['os.py', 19], ['real.txt', 3]]);
      });
    });
    test('★ 監査の任意 9: 番の箱が途中で消えても、次の箱の /work は上限つきのメモリのまま', async () => {
      await own(async (w) => {
        await realDocker.exec(['rm', '-f', w.holder]);
        const r = await run('import os\nb = os.urandom(8 * 1024 * 1024)\ni = 0\ntry:\n  while True:\n    open(f"/work/big{i}.bin", "wb").write(b)\n    i += 1\nexcept OSError as e:\n  print("STOP", e.errno, i * 8)', DEFAULT_LIMITS, w);
        expect(r.stdout).toMatch(/STOP 28 200/);
      });
    });
    test('★ 監査の任意 4: 置き場 (volume) が消えていたら箱を立てず、上限なしの volume も作らない', async () => {
      const w = newWorkspace(root);
      await openWorkspace(w);
      await realDocker.exec(['rm', '-f', w.holder]);
      await realDocker.exec(['volume', 'rm', w.volume]);
      await expect(run('print(1)', DEFAULT_LIMITS, w)).rejects.toThrow(/メモリのまま在りません/);
      expect((await realDocker.exec(['volume', 'ls', '-q'])).stdout).not.toContain(w.volume);
      expect(await closeWorkspace(w, { root })).toBe(true);
    });
    test('★ 監査の任意 3: 長い日本語の名前を 200 個作られても、数えた答えが切れない', async () => {
      await own(async (w) => {
        await run('for i in range(220): open(f"/work/{i:03d}" + "長" * 80 + ".txt", "w").write("x")', DEFAULT_LIMITS, w);
        const info = await inspectWork(w);
        expect(info?.files).toHaveLength(200);
        expect(info?.top).toBe(220);
      });
    });
    test('closeWorkspace の後は、番の箱も置き場も残らない', async () => {
      const w = newWorkspace(root);
      await openWorkspace(w);
      expect(await closeWorkspace(w, { root })).toBe(true);
      const ps = await realDocker.exec(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}']);
      const vs = await realDocker.exec(['volume', 'ls', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Name}}']);
      expect(ps.stdout).not.toContain(w.holder);
      expect(vs.stdout).not.toContain(w.volume);
      expect(fs.existsSync(w.dir)).toBe(false);
    });
  });

  test('出力の日本語は塊の境目でも割れない', async () => {
    const r = await run('import sys\nsys.stdout.write("日本語" * 20000)', { ...DEFAULT_LIMITS, maxOutputChars: 100_000 });
    expect(r.stdout.length).toBe(60_000);
    expect(r.stdout).not.toMatch(/�/);
  });
  test('表・グラフ・スライドを作れる (日本語の字つき)・取り出せる', async () => {
    await own(async (w) => {
      const r = await run([
        'import openpyxl, matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt; from pptx import Presentation',
        'plt.rcParams["font.family"]="IPAexGothic"',
        'wb=openpyxl.Workbook(); ws=wb.active; ws.append(["月","売上"]); ws.append(["1月",100]); ws.append(["合計","=SUM(B2:B2)"]); wb.save("/work/表.xlsx")',
        'plt.bar(["1月"],[100]); plt.title("売上"); plt.savefig("/work/グラフ.png")',
        'p=Presentation(); s=p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text="売上"; p.save("/work/スライド.pptx")',
        'print("done")',
      ].join('\n'), DEFAULT_LIMITS, w);
      expect(r.stderr).not.toMatch(/findfont|Glyph/);
      expect(r.stdout.trim()).toBe('done');
      const out = await copyOutputs(w);
      expect(out.files.map((f) => f.name).sort()).toEqual(['グラフ.png', 'スライド.pptx', '表.xlsx'].sort());
      for (const f of out.files) expect(f.data.length).toBeGreaterThan(0);
    });
  });
  test('★ 12-19 案 A・B・C: 字を決めずに描いても日本語になる・Word・PDF・祝日・QR コードを作れる・xlsx の式を数える', async () => {
    await own(async (w) => {
      const r = await run([
        'import openpyxl, datetime, jpholiday, qrcode, docx, fpdf, matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt',
        'plt.bar(["一月"],[-100]); plt.title("売上"); plt.savefig("/work/g.png")',
        'wb=openpyxl.Workbook(); ws=wb.active; ws.append([1]); ws.append(["=SUM(A1:A1)"]); ws.append(["=A2*2"]); wb.save("/work/式.xlsx")',
        'wb=openpyxl.Workbook(); wb.active.append([1, 2]); wb.save("/work/値.xlsx")',
        'd=docx.Document(); d.add_heading("議事録"); d.save("/work/m.docx")',
        'p=fpdf.FPDF(); p.add_page(); p.add_font("IPAexG", fname="/usr/share/fonts/opentype/ipaexfont-gothic/ipaexg.ttf"); p.set_font("IPAexG", size=12); p.cell(text="御見積書"); p.output("/work/q.pdf")',
        'qrcode.make("https://example.com").save("/work/qr.png")',
        'print(jpholiday.is_holiday_name(datetime.date(2027, 1, 11)))',
      ].join('\n'), DEFAULT_LIMITS, w);
      expect(r.stderr).not.toMatch(/findfont|Glyph/);
      expect(r.stdout.trim()).toBe('成人の日');
      const info = await inspectWork(w);
      expect(info?.formulas).toEqual({ '式.xlsx': 2, '値.xlsx': 0 });
      expect(info?.files.map(([n]) => n).sort()).toEqual(['g.png', 'm.docx', 'q.pdf', 'qr.png', '値.xlsx', '式.xlsx'].sort());
    });
  });
  test('★ 12-20 案 A: 部屋の添付を /work に置ける・読める・リンクの先には書かない・変えなければ出し直さない', async () => {
    await own(async (w) => {
      const csv = Buffer.from(['品名,数', 'りんご,3', 'みかん,4', ''].join(String.fromCharCode(10)), 'utf8');
      const media = (name: string) => ({ ok: true, status: 200, json: async () => ({ file_name: name, file_size: csv.length, data_base64: csv.toString('base64') }) });
      const b = withRoomFiles({ specs: [], refused: [], async call() { return ''; }, async close() {} }, {
        login: async () => 'T', keyUrl: 'http://k', roomId: 'r', ws: w, fetchJson: async (url) => media(url.includes('index=1') ? 'link.csv' : '売上.csv'),
      });
      const id = '22222222-2222-4222-8222-222222222222';
      expect(await b.call('put_file_in_work', { message_id: id })).toContain('/work/売上.csv');
      const r = await run('import csv; print(sum(int(r["数"]) for r in csv.DictReader(open("/work/売上.csv", encoding="utf-8"))))', DEFAULT_LIMITS, w);
      expect(r.stdout.trim()).toBe('7');
      // 台本が同じ名前のリンクを置いていても、その先に書かない (O_EXCL | O_NOFOLLOW で断る)
      await run('import os; os.symlink("/work/target.txt", "/work/link.csv")', DEFAULT_LIMITS, w);
      expect(await b.call('put_file_in_work', { message_id: id, index: 1 })).toMatch(/^エラー: \/work に書けませんでした/);
      expect((await inspectWork(w))?.files.map(([n]) => n)).not.toContain('target.txt');
      // 置いたまま変えていない 売上.csv は出し直さない
      expect((await copyOutputs(w)).files).toEqual([]);
    });
  });
});

d('★ 12-20 小野さん「A」: 番の箱を替えても置き場の中身は残る・使っている置き場は掃除に消されない (docs/18 §5.4)', () => {
  test('書く → 番の箱を替える → 中身がある → 古い時刻とみなしても掃除は置き場を消せない → 番の箱を止めると中身は消える', async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), '.lhbox-keep-'));
    const ws = newWorkspace(root);
    try {
      await openWorkspace(ws);
      const w = await runInBox({ code: "open('/work/a.txt','w').write('x'*10)", ws, step: 1 });
      expect(w.exitCode).toBe(0);
      const old = ws.holder;
      const t0 = Date.now();
      expect(await keepWorkspace(ws, { now: t0 + 6 * 60_000 })).toBe('renewed');
      expect(ws.holder).not.toBe(old);
      expect((await inspectWork(ws))?.files).toEqual([['a.txt', 10]]);
      // 33 分後の掃除: 置き場の名前は 30 分より古いが、新しい番の箱 (27 分) が付けているので docker volume rm が断る
      // ★ 一覧はこの試しの物だけに絞る (時計を 33 分進めるので、本番の /lh が今使っている箱まで「古い」と消さないように)
      const mine: DockerRunner = { async exec(args, o) { const r = await realDocker.exec(args, o); if ((args[0] === 'ps' || (args[0] === 'volume' && args[1] === 'ls')) && r.code === 0) return { ...r, stdout: r.stdout.split(/\s+/).filter((n) => n === ws.holder || n === ws.volume || n === old).join(' ') }; return r; } };
      const swept = await cleanupStale(root, mine, { olderThanMs: 30 * 60_000, now: t0 + 33 * 60_000 });
      expect(swept.volumes).toBe(0);
      expect((await inspectWork(ws))?.files).toEqual([['a.txt', 10]]);
      // 番の箱が終わったら (30 分使わなかった) lost
      await realDocker.exec(['rm', '-f', ws.holder]);
      expect(await keepWorkspace(ws)).toBe('lost');
    } finally {
      ws.opened = true;
      await closeWorkspace(ws, { root });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
