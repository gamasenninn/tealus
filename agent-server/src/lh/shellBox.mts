/**
 * ★ 12-19 LH のシェルの箱 (docs/18 §4.8、小野さん「シェル用のサンドボックスの構築」)。
 *
 * ③ (答えを作る段) の Python を、1 回ずつ `docker run --rm` の箱で動かす。
 * - 置き場は依頼ごとに 1 つ (メモリの volume・200MB・2,000 個。番の箱が付けておく)、箱はシェル 1 回ごとに 1 つ (runInBox)。箱に渡すのはその置き場だけ (/work)
 * - 柵は 12-15 に手元で 9 項目確かめた形 (boxArgs): ネットなし・uid 1000・権限なし・中は読むだけ・メモリ/CPU/プロセス数/時間に上限・環境変数を渡さない
 * - 台本は標準入力で渡す (★ 12-19 監査 1 周目: /work の中に書くと、前の回の箱がそこをリンクにすり替え、ハーネスがこのマシンのファイルを上書きできた)
 * - 時間の上限は箱の中 (timeout) と外 (docker の CLI) の 2 段。終わったら (時間切れ・失敗でも) 必ず名前で消し、消せたかを確かめる
 * - 何を動かしたか (台本の全文・終わり方・出力の大きさ・秒数) を記録に残す (withShell の log)。記録は repo の外・本人だけ
 * ★ 箱が守らないもの (渡したデータ・出てくる中身) は箱の外で守る。ここで固定するのはハーネス自身の間違い
 *   (違うフォルダを渡す・消し忘れる・鍵を渡す・リンクをたどる) で、__tests__/unit/lhShellBox.test.mts が見張る
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { Bridge } from './toolBridge.mts';
import { throwIfCancelled } from './cancel.mts';

export const BOX_IMAGE = 'tealus-lh-box:1';
export const BOX_PREFIX = 'lh-box-';
export const BOX_LABEL = 'tealus.lh-box=1';

export interface BoxLimits {
  memory: string; cpus: string; pids: number; tmpfs: string; timeoutMs: number; maxOutputChars: number;
  /**
   * ★ 12-19 小野さん A 案: /work の量の上限。/work はこの PC のフォルダでなく、Docker の中のメモリの置き場 (tmpfs の volume)。
   * 大きさと数 (inode) を Linux が数えて断る (ENOSPC) ので、開いたまま消す・一度に場所を取る (truncate) 書き方でも越えない (fable 監査 905c65d1 の差し戻し 2 件)
   */
  diskBytes: number; diskEntries: number;
}
/** 12-15 の柵の試しの値 (メモリだけ、グラフとスライドを作るのに 512m へ広げた)。/work は 12-19 */
export const DEFAULT_LIMITS: BoxLimits = {
  memory: '512m', cpus: '1', pids: 64, tmpfs: '/tmp:rw,noexec,nosuid,size=64m', timeoutMs: 60_000, maxOutputChars: 16_000,
  diskBytes: 200 * 1024 * 1024, diskEntries: 2_000,
};
const mb = (n: number) => `${Math.round(n / 1024 / 1024)}MB`;
export const VOLUME_PREFIX = 'lh-work-';
/** 番の箱が自分で終わるまでの秒 (起動時の掃除の 30 分と同じ。agent-server が落ちても残り続けない) */
export const HOLD_SECONDS = 1800;
/** 箱の中の timeout で止まらなかったときに、外 (docker の CLI) で打ち切るまでの余裕 */
const OUTER_GRACE_MS = 15_000;
/** 1 便で箱を動かす回数の上限 (★ 監査 2 周目: 1 つの手に run_python を何個でも並べられ、起動時の掃除の 30 分が言い切れなかった) */
export const MAX_RUNS = 8;

export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }
export interface DockerRunner { exec(args: string[], opts?: { timeoutMs?: number; maxChars?: number; input?: string }): Promise<ExecResult> }

/** 本物の docker。input は標準入力に渡す。★ 字の塊の境目で日本語が割れないよう StringDecoder で読む (監査 1 周目) */
export const realDocker: DockerRunner = {
  exec(args, { timeoutMs = 30_000, maxChars = 16_000, input } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
      const out = { stdout: '', stderr: '' };
      const dec = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      let truncated = false;
      let timedOut = false;
      const take = (k: 'stdout' | 'stderr', s: string) => {
        if (out[k].length >= maxChars) { if (s) truncated = true; return; }
        const next = out[k] + s;
        if (next.length > maxChars) { truncated = true; out[k] = next.slice(0, maxChars); } else out[k] = next;
      };
      child.stdout!.on('data', (c: Buffer) => take('stdout', dec.stdout.write(c)));
      child.stderr!.on('data', (c: Buffer) => take('stderr', dec.stderr.write(c)));
      if (input !== undefined && child.stdin) {
        child.stdin.on('error', () => {});   // 箱が先に終わったとき (EPIPE) は無視
        child.stdin.end(input, 'utf8');
      }
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        take('stdout', dec.stdout.end());
        take('stderr', dec.stderr.end());
        resolve({ code: timedOut ? null : code, ...out, timedOut, truncated });
      });
    });
  },
};

/** 箱を動かす docker の引数 (★ 全体を lhShellBox.test.mts が 1 字単位で固定している。足すときはテストも直す) */
export function boxArgs(o: { name: string; volume: string; image: string; limits: BoxLimits }): string[] {
  return [
    'run', '--rm', '-i', '--name', o.name,
    '--label', BOX_LABEL,
    '--pull', 'never',   // イメージが無いときに Docker Hub へ取りに行かない
    '--network', 'none',
    '--user', '1000:1000',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only',
    '--tmpfs', o.limits.tmpfs,
    '--memory', o.limits.memory,
    '--memory-swap', o.limits.memory,
    '--cpus', o.limits.cpus,
    '--pids-limit', String(o.limits.pids),
    '-v', `${o.volume}:/work`,
    '-w', '/work',
    o.image,
    // ★ 箱の中にも時間の上限 (外の CLI を止めただけでは箱が走り続けうる。監査 1 周目)
    'timeout', '-k', '5', String(Math.ceil(o.limits.timeoutMs / 1000)),
    'python3', '-',
  ];
}

/** ★ 12-19 A 案: 依頼ごとの /work の置き場 (メモリの volume) を作る引数。大きさと数に上限 */
export function volumeArgs(volume: string, limits: BoxLimits): string[] {
  return [
    'volume', 'create', '--driver', 'local', '--label', BOX_LABEL,
    '--opt', 'type=tmpfs', '--opt', 'device=tmpfs',
    '--opt', `o=size=${limits.diskBytes},nr_inodes=${limits.diskEntries},uid=1000,gid=1000,mode=0700`,
    volume,
  ];
}
/**
 * 番の箱の引数。メモリの volume は「どの箱も付けていない」瞬間に中身が消えるので、依頼の間ずっと付けておく箱を 1 つ立てる。
 * 中では sleep だけ (台本は動かさない)。柵はネットなし・uid 1000・権限なし・読むだけ・メモリ 64m (スワップなし)・CPU 0.5・プロセス 16 (台本の箱より小さい)。HOLD_SECONDS で自分で終わる
 */
export function holderArgs(o: { name: string; volume: string; image: string }): string[] {
  return [
    'run', '-d', '--rm', '--name', o.name,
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
    '-v', `${o.volume}:/work`,
    o.image,
    'sleep', String(HOLD_SECONDS),
  ];
}

/** LH の置き場 (repo の外) */
export function harnessRoot(home = os.homedir()): string {
  return path.join(home, '.tealus', 'local-harness');
}
/** 作業のフォルダの置き場 */
export function workRoot(home = os.homedir()): string {
  return path.join(harnessRoot(home), 'work');
}
/** 記録の置き場 */
export function shellLogPath(home = os.homedir(), date = new Date()): string {
  const d = new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 10);   // JST の日付
  return path.join(harnessRoot(home), 'shell-log', `${d}.jsonl`);
}

/** p が root の真下のフォルダか (root そのもの・外・2 段下は違う) */
function isWorkDir(p: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep);
}

/**
 * ★ 12-19 Windows の権限: 置き場は受け継ぎで CodexSandboxUsers にも読めていた。受け継ぎを切り、本人・SYSTEM・管理者だけにする
 * (mode 0o700 は Windows では効かない)。中のフォルダとファイルはこれを受け継ぐ
 */
export function icaclsArgs(dir: string, user: string): string[] {
  return [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'];
}
const restricted = new Set<string>();
/** 置き場の権限を本人だけにする (プロセスで 1 回、失敗したら次に呼ばれたときにやり直す)。投げない */
export function restrictDir(dir: string): boolean {
  if (restricted.has(dir)) return true;
  let ok: boolean;
  if (process.platform === 'win32') {
    const r = spawnSync('icacls', icaclsArgs(dir, os.userInfo().username), { windowsHide: true, encoding: 'utf8' });
    ok = r.status === 0;
  } else {
    try { fs.chmodSync(dir, 0o700); ok = true; } catch { ok = false; }   // 既にあるフォルダには mkdir の mode が効かない
  }
  if (ok) restricted.add(dir);
  else process.emitWarning(`[LH] 置き場の権限を絞れません: ${dir}`);
  return ok;
}

/** 依頼ごとの空のフォルダを作る。★ 置き場の権限は本人だけ (restrictDir) */
export function makeWorkDir(root = workRoot()): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  restrictDir(root);
  const stamp = new Date(Date.now() + 9 * 3600_000).toISOString().replace(/\D/g, '').slice(0, 14);
  const dir = path.join(root, `${stamp}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** 依頼のフォルダを消す。★ root の真下のフォルダでなければ断る (違う場所を消さない。removeTree はリンクの先へ下りない) */
export function removeWorkDir(dir: string, root = workRoot()): void {
  if (!isWorkDir(dir, root)) throw new Error(`作業のフォルダではないので消しません: ${dir}`);
  if (fs.existsSync(dir) || isLink(dir)) removeTree(dir);
}
function isLink(p: string): boolean {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}
/**
 * ★ 監査 2 周目: 箱の中で作ったフォルダへのリンク (Linux のリンク) は、Windows の fs.rmSync(recursive) が
 * 「The file cannot be accessed by the system」で投げて残る。unlinkSync なら消せる (12-19 実測) ので、自前で下りる。リンクの先へは下りない
 */
function removeTree(p: string): void {
  let st: fs.Stats | null = null;
  try { st = fs.lstatSync(p); } catch { /* 読めない物は下の unlink / rmdir に任せる */ }
  if (st && st.isDirectory() && !st.isSymbolicLink()) {
    for (const name of fs.readdirSync(p)) removeTree(path.join(p, name));
    fs.rmdirSync(p);
    return;
  }
  try { fs.unlinkSync(p); } catch (err) {
    try { fs.rmdirSync(p); } catch { throw err; }   // Windows のフォルダへのリンク (junction) は rmdir で消える
  }
}

export interface OutputFile { name: string; data: Buffer }

/**
 * ★ 12-19 A 案: 依頼ごとの作業の置き場。/work はメモリの volume (大きさと数に上限) で、番の箱 (holder) が依頼の間それを付けておく。
 * dir はこの PC のフォルダで、出来たファイルを取り出す先 (1 個 20MB・5 個まで。取り出す前に大きさを見る)
 * 箱は最初の run_python で開く (シェルを使わない依頼では Docker に触らない)
 */
export interface Workspace {
  id: string; volume: string; holder: string; dir: string; opened: boolean;
  /** ★ 12-20 案 A: 部屋の添付から /work に置いたファイル (名前 → 中身の sha256)。変えていなければ部屋に出し直さない (roomFiles.mts) */
  placed?: Record<string, string>;
  /** ★ 12-20 対話の CLI: 箱を止められなかった問いの後。この置き場ではもう箱を動かさない (まだ書いている箱がいるかもしれない) */
  broken?: boolean;
}
function stamp(ws: Workspace, now: number): void {
  ws.id = `${Math.floor(now / 1000)}-${crypto.randomBytes(4).toString('hex')}`;
  ws.volume = `${VOLUME_PREFIX}${ws.id}`;
  ws.holder = `${BOX_PREFIX}${ws.id}-hold`;
}
export function newWorkspace(root = workRoot(), now = Date.now()): Workspace {
  const ws: Workspace = { id: '', volume: '', holder: '', dir: makeWorkDir(root), opened: false };
  stamp(ws, now);
  return ws;
}
/**
 * 置き場と番の箱を立てる。だめなら作りかけを消して投げる。
 * ★ 2 周目の任意 A: 名前の時刻は開いたときに付け直し、取り出し先のフォルダの時刻も今にする
 *   (依頼が始まって 30 分たってから最初の run_python を呼んでも、31 分後の掃除に「古い」と消されない)
 */
export async function openWorkspace(ws: Workspace, o: { docker?: DockerRunner; image?: string; limits?: BoxLimits; now?: number } = {}): Promise<void> {
  if (ws.opened) return;
  const docker = o.docker ?? realDocker;
  const now = o.now ?? Date.now();
  stamp(ws, now);
  fs.mkdirSync(ws.dir, { recursive: true, mode: 0o700 });   // 掃除に消されていても作り直す
  fs.utimesSync(ws.dir, new Date(now), new Date(now));
  const v = await docker.exec(volumeArgs(ws.volume, o.limits ?? DEFAULT_LIMITS), { timeoutMs: 30_000 });
  if (v.code !== 0) {
    // ★ 監査の任意 5: 時間切れでも置き場は出来ていることがある (opened にならないので closeWorkspace は消さない)
    await removeVolume(docker, ws.volume);
    throw new Error(`置き場を作れません: ${v.stderr.trim() || (v.timedOut ? '時間切れ' : v.code)}`);
  }
  const h = await docker.exec(holderArgs({ name: ws.holder, volume: ws.volume, image: o.image ?? BOX_IMAGE }), { timeoutMs: 30_000 }).catch((err: unknown) => ({ ...EMPTY, code: -1, stderr: err instanceof Error ? err.message : String(err) }));
  if (h.code !== 0) {
    await removeBox(docker, ws.holder);
    await removeVolume(docker, ws.volume);
    throw new Error(`番の箱を立てられません: ${h.stderr.trim() || h.code}`);
  }
  ws.opened = true;
}
const EMPTY: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false };

/** ★ 12-20 対話の CLI: 番の箱がこれより古ければ、問いを始めるときに替える (1 問は箱 8 回 × 75 秒 = 10 分までなので、残り 25 分あれば足りる) */
export const RENEW_AFTER_MS = 5 * 60_000;
/**
 * ★ 12-20 小野さん「A」(docs/18 §5.4): 対話の CLI は置き場を起動のあいだ使い続ける。問いを始めるときに呼ぶ。
 * - idle: まだ開いていない (最初の run_python で開く)
 * - kept: 番の箱は新しい (または替えられなかったが、まだ動いている)
 * - renewed: 同じ置き場に新しい番の箱を立て、古い方を消した。名前の時刻が新しくなるので起動時の掃除に消されない
 *   (置き場は付けている箱があるあいだ docker volume rm が断る)
 * - lost: 番の箱が終わっている (30 分使わなかった)。メモリの置き場は付けている箱が無くなると中身が消えるので、呼んだ側が新しい置き場にする
 */
export async function keepWorkspace(ws: Workspace, o: { docker?: DockerRunner; image?: string; now?: number } = {}): Promise<'idle' | 'kept' | 'renewed' | 'lost'> {
  if (!ws.opened) return 'idle';
  const docker = o.docker ?? realDocker;
  const now = o.now ?? Date.now();
  const st = await docker.exec(['inspect', '-f', '{{.State.Running}}', ws.holder], { timeoutMs: 15_000 }).catch(() => null);
  // ★ 監査 4 周目 任意: 確かめられない (時間切れ・docker が投げた) だけでは lost にしない (生きている置き場を消してしまう)。
  //   「そんな箱は無い」か Running が false のときだけ
  if (!st || st.timedOut) return 'kept';
  if (st.code !== 0) return /no such (object|container)/i.test(st.stderr) ? 'lost' : 'kept';
  if (st.stdout.trim() !== 'true') return 'lost';
  const born = boxCreatedMs(ws.holder);
  if (born !== null && now - born < RENEW_AFTER_MS) return 'kept';
  const name = `${BOX_PREFIX}${Math.floor(now / 1000)}-${crypto.randomBytes(4).toString('hex')}-hold`;
  const h = await docker.exec(holderArgs({ name, volume: ws.volume, image: o.image ?? BOX_IMAGE }), { timeoutMs: 30_000 }).catch(() => null);
  if (!h || h.code !== 0) { await removeBox(docker, name); return 'kept'; }
  const old = ws.holder;
  ws.holder = name;
  await removeBox(docker, old);   // 消せなくても、古い番の箱は 30 分で自分から終わる
  try { fs.utimesSync(ws.dir, new Date(now), new Date(now)); } catch { /* 無ければ、そのフォルダは 30 分の掃除の範囲に入らない */ }
  return 'renewed';
}
/** ★ 12-20 対話の CLI: 出したファイルの中身を覚える。変えていなければ次の問いで出し直さない (copyOutputs は placed と同じに扱う) */
export function rememberOutputs(ws: Workspace, files: OutputFile[]): void {
  ws.placed ??= Object.create(null) as Record<string, string>;
  for (const f of files) ws.placed[f.name] = crypto.createHash('sha256').update(f.data).digest('hex');
}

/** /work の様子: 直下のふつうのファイル (200 個まで) と空き。番の箱の中で数える */
export interface WorkInfo { files: Array<[string, number]>; top: number; free: number; ifree: number; /** ★ 12-19 案 C: xlsx ごとの式の数 (数えられなかった物は載らない) */ formulas?: Record<string, number> }
/**
 * ★ -I: 台本が /work に json.py などを置いても読み込まない (番の箱の中の数えるプログラムを乗っ取らせない)。-w /: /work で動かさない
 * ★ 12-19 案 C: xlsx (20 個まで) の中のシートの式 (<f>) を数える。リンクはたどらない (O_NOFOLLOW)・1 枚 50MB を超えるシートは読まない
 *   (3 バイトの印を 1MB ずつ読むので、前の 2 バイトを持ち越す。2 バイトに印は収まらないので二重に数えない)
 */
const INSPECT = [
  'import os, json, zipfile',
  "st = os.statvfs('/work')",
  'fs = []',
  'n = 0',
  "for e in os.scandir('/work'):",
  '    n += 1',
  "    if len(fs) < 200 and not e.name.startswith('.') and e.is_file(follow_symlinks=False):",
  '        fs.append([e.name, e.stat(follow_symlinks=False).st_size])',
  'formulas = {}',
  "for name, _ in [f for f in sorted(fs) if f[0].lower().endswith('.xlsx')][:20]:",
  '    try:',
  "        with os.fdopen(os.open(os.path.join('/work', name), os.O_RDONLY | os.O_NOFOLLOW), 'rb') as raw, zipfile.ZipFile(raw) as z:",
  '            c = 0',
  '            for i in z.infolist():',
  "                if not (i.filename.startswith('xl/worksheets/') and i.filename.endswith('.xml')) or i.file_size > 50_000_000:",
  '                    continue',
  '                with z.open(i) as h:',
  "                    tail = b''",
  '                    while True:',
  '                        b = h.read(1 << 20)',
  '                        if not b:',
  '                            break',
  "                        c += (tail + b).count(b'<f>') + (tail + b).count(b'<f ')",
  '                        tail = b[-2:]',
  '            formulas[name] = c',
  '    except Exception:',
  '        pass',
  "print(json.dumps({'files': sorted(fs), 'top': n, 'free': st.f_bavail * st.f_frsize, 'ifree': st.f_favail, 'formulas': formulas}))",
].join('\n');
export async function inspectWork(ws: Workspace, docker: DockerRunner = realDocker): Promise<WorkInfo | null> {
  if (!ws.opened) return null;
  try {
    const r = await docker.exec(['exec', '-i', '-w', '/', ws.holder, 'python3', '-I', '-'], { timeoutMs: 30_000, maxChars: 512_000, input: INSPECT });   // ★ 監査の任意 3: 長い日本語の名前 200 個 (\u の書き方で 1 字 6 字) でも切れない
    if (r.code !== 0 || r.truncated) return null;
    const j = JSON.parse(r.stdout) as WorkInfo;
    if (!Array.isArray(j.files) || typeof j.free !== 'number' || typeof j.ifree !== 'number') return null;
    return j;
  } catch { return null; }
}
/** /work が一杯か (大きさの残りが 1MB 未満か、数の残りが 0) */
export function workFull(info: WorkInfo | null): boolean {
  return !!info && (info.free < 1024 * 1024 || info.ifree <= 0);
}

/** Windows で作れない名前・まぎらわしい名前は取り出さない */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
/**
 * ★ 監査の任意 2: 字の向きを変える字・見えない字 (向きを逆にする字を頭に置くと、部屋で「exe.png」のように見える)。
 * ★ 2 周目の任意 B・C・D: 書式の字 (Cf)・制御の字 (Cc)・行と段落の区切り (Zl・Zp) をまとめて断る。字はそのまま書かず \p で書く (エディタが黙って落とさないように)。
 *   つなぎの字 (U+200D) だけは通す (家族などのつなぎ絵文字に使う)
 */
function hiddenChar(n: string): boolean {
  return [...n].some((c) => c.codePointAt(0) !== 0x200d && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(c));
}
/** Windows の名前に使えない字 (逆斜線はコードの字の書き方で落ちやすいので字の番号で書く) */
const BAD_CHARS = ['/', String.fromCharCode(92), ':', '*', '?', '"', '<', '>', '|'];
export function safeName(n: string): boolean {
  // ★ 2 周目の任意 B: 片割れのサロゲートだけを断る (対になった絵文字・「𠮷」は通す)
  return n.length > 0 && n.length <= 200 && !BAD_CHARS.some((c) => n.includes(c)) && !/[. ]$/.test(n) && !n.startsWith('.') && !RESERVED.test(n) && !/\p{Cs}/u.test(n) && !hiddenChar(n);
}

/**
 * 出来たファイルを取り出す (/work の直下のふつうのファイルだけ。リンク・中のフォルダ・. で始まる物は出さない)。
 * ★ 取り出す前に箱の中で大きさを見る (docker cp は穴のあるファイルを実体にして C に書く。12-19 に 3GB で確かめた)。取り出した後も見る
 */
export async function copyOutputs(ws: Workspace, docker: DockerRunner = realDocker, { maxFiles = 5, maxBytes = 20 * 1024 * 1024 } = {}): Promise<{ files: OutputFile[]; skipped: string[]; /** ★ 12-20 監査 4 周目: /work に在るが、変えていないので出し直さなかった物 (「出来ていません」と言わないため) */ kept?: string[] }> {
  const files: OutputFile[] = [];
  const skipped: string[] = [];
  const kept: string[] = [];
  const info = await inspectWork(ws, docker);
  if (!info) return { files, skipped: ws.opened ? ['(/work を読めなかったので、ファイルは出しません)'] : [] };
  for (const [name, size] of info.files) {
    if (!safeName(name)) { skipped.push(`${name} (使えない名前)`); continue; }
    if (size > maxBytes) { skipped.push(`${name} (大きすぎる)`); continue; }
    if (files.length >= maxFiles && !(ws.placed && Object.hasOwn(ws.placed, name))) { skipped.push(`${name} (数の上限)`); continue; }   // 置いた物は中身を見てから (変えていなければ数えない)
    const dest = path.join(ws.dir, name);
    const r = await docker.exec(['cp', `${ws.holder}:/work/${name}`, dest], { timeoutMs: 60_000 }).catch(() => null);
    let st: fs.Stats | null = null;
    try { st = fs.lstatSync(dest); } catch { /* 無い */ }
    if (!r || r.code !== 0 || !st || !st.isFile() || st.size > maxBytes) {
      if (st) { try { removeTree(dest); } catch { /* フォルダごと消す */ } }
      skipped.push(`${name} (取り出せない)`);
      continue;
    }
    const data = fs.readFileSync(dest);
    // ★ 12-20 案 A: 部屋の添付から置いたまま変えていないファイルは出し直さない (元は部屋にある)
    if (ws.placed && Object.hasOwn(ws.placed, name) && ws.placed[name] === crypto.createHash('sha256').update(data).digest('hex')) {
      try { removeTree(dest); } catch { /* フォルダごと消す */ }
      kept.push(name);
      continue;
    }
    if (files.length >= maxFiles) { try { removeTree(dest); } catch { /* 下で数える */ } skipped.push(`${name} (数の上限)`); continue; }
    files.push({ name, data });
  }
  return kept.length ? { files, skipped, kept } : { files, skipped };
}

async function removeVolume(docker: DockerRunner, volume: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await docker.exec(['volume', 'rm', volume], { timeoutMs: 15_000 });
      if (r.code === 0 || /no such volume/i.test(r.stderr)) return true;
    } catch { /* もう 1 回 */ }
  }
  return false;
}
/** 番の箱・置き場・取り出し先のフォルダを消す。Docker の物を消せたかを返す (フォルダを消せなければ投げる) */
export async function closeWorkspace(ws: Workspace, { docker = realDocker, root = workRoot() }: { docker?: DockerRunner; root?: string } = {}): Promise<boolean> {
  let ok = true;
  if (ws.opened) {
    ok = await removeBox(docker, ws.holder);
    ok = (await removeVolume(docker, ws.volume)) && ok;
  }
  removeWorkDir(ws.dir, root);
  return ok;
}

export interface BoxRun { name: string; exitCode: number | null; stdout: string; stderr: string; ms: number; timedOut: boolean; truncated: boolean; /** 箱を消せたと確かめられなかった */ removeFailed: boolean }

/** 名前で消す。「そんな箱は無い」は消えている (--rm で消えた) とみなす。失敗したら 1 回やり直す */
async function removeBox(docker: DockerRunner, name: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await docker.exec(['rm', '-f', name], { timeoutMs: 15_000 });
      if (r.code === 0 || /no such container|already in progress/i.test(r.stderr)) return true;
    } catch { /* もう 1 回 */ }
  }
  return false;
}

/**
 * 箱を 1 つ立てて (/work は依頼の置き場)、台本を標準入力で渡して動かし、名前で消す
 * ★ 12-30 signal (docs/18 §4.7・§4.8、#701 の 5): 止めるボタンの合図。立っていれば箱を立てずに LhCancelledError、
 *   走っている間に立ったら、この台本の箱を名前で止める (docker rm -f)。番の箱と置き場には触らない (片づけは便の終わりの closeWorkspace)
 */
export async function runInBox(o: { code: string; ws: Workspace; step: number; docker?: DockerRunner; image?: string; limits?: BoxLimits; now?: () => number; signal?: AbortSignal }): Promise<BoxRun> {
  throwIfCancelled(o.signal);
  if (!o.ws.opened || !o.ws.volume.startsWith(VOLUME_PREFIX)) throw new Error(`作業の置き場が開いていないので箱を動かしません: ${o.ws.volume}`);
  const docker = o.docker ?? realDocker;
  // ★ 監査の任意 4: 置き場が消えていると、docker run が同じ名前で上限なしのふつうの volume を作る (C の側のディスク)。毎回 tmpfs のまま在るかを見る
  const vi = await docker.exec(['volume', 'inspect', '--format', '{{index .Options "type"}}', o.ws.volume], { timeoutMs: 15_000 }).catch(() => null);
  if (!vi || vi.code !== 0 || vi.stdout.trim() !== 'tmpfs') throw new Error(`作業の置き場がメモリのまま在りません: ${o.ws.volume}`);
  const limits = o.limits ?? DEFAULT_LIMITS;
  const now = o.now ?? Date.now;
  // 名前に作った時刻 (秒) を入れる: 起動時の掃除が「古い箱」だけを選べるように
  const name = `${BOX_PREFIX}${Math.floor(Date.now() / 1000)}-${crypto.randomBytes(4).toString('hex')}-${o.step}`;
  throwIfCancelled(o.signal);
  const started = now();
  let r: ExecResult;
  const onCancel = () => { void removeBox(docker, name); };   // ★ 12-30 止めるボタン: この台本の箱を名前で止める
  o.signal?.addEventListener('abort', onCancel, { once: true });
  try {
    r = await docker.exec(boxArgs({ name, volume: o.ws.volume, image: o.image ?? BOX_IMAGE, limits }), { timeoutMs: limits.timeoutMs + OUTER_GRACE_MS, maxChars: limits.maxOutputChars, input: o.code });
  } catch (err) {
    o.signal?.removeEventListener('abort', onCancel);
    // 投げたときも消す。消せなければ印を付けて投げ直す (監査 2 周目の任意 3)
    const removed = await removeBox(docker, name);
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { removeFailed: !removed });
  }
  o.signal?.removeEventListener('abort', onCancel);
  const ms = now() - started;   // ★ 監査 3 周目: 箱を消す時間は入れない
  const removed = await removeBox(docker, name);
  // 箱の中の timeout は 124 (止めた)・137 (-k で殺した) で終わる。★ 監査 2 周目: 137 はメモリの上限で殺されたときも出るので、上限の秒まで走ったときだけ時間切れ
  const timedOut = r.timedOut || ((r.code === 124 || r.code === 137) && ms >= limits.timeoutMs);
  return { name, exitCode: r.code, stdout: r.stdout, stderr: r.stderr, ms, timedOut, truncated: r.truncated, removeFailed: !removed };
}

/** 名前から作った時刻 (ミリ秒) を読む。読めなければ null */
export function boxCreatedMs(name: string): number | null {
  const m = new RegExp(`^/?(?:${BOX_PREFIX}|${VOLUME_PREFIX})(\\d{9,})-`).exec(name);
  return m ? Number(m[1]) * 1000 : null;
}

/**
 * 落ちた後に残った箱とフォルダを消す (agent-server の起動時に呼ぶ)。
 * ★ 監査 1 周目: 起動の直後に来た便や、別のプロセスの CLI の試しが同じ置き場を使っているので、古い物 (既定 30 分より前) だけを消す。
 *   1 便の run_python は MAX_RUNS 回まで (1 回は最大 60 + 15 秒) で、箱は中の timeout で止まるので、30 分より古い物は持ち主がいない
 * ★ 監査 2 周目: 1 つ消せなくても残りは続ける (消せなかった数を返す)
 */
export async function cleanupStale(root = workRoot(), docker: DockerRunner | null = realDocker, { olderThanMs = 30 * 60_000, now = Date.now() } = {}): Promise<{ boxes: number; volumes: number; dirs: number; failed: number }> {
  let boxes = 0;
  let volumes = 0;
  let dirs = 0;
  let failed = 0;
  const isOld = (n: string) => { const t = boxCreatedMs(n); return t !== null && now - t > olderThanMs; };
  if (docker) {
    const ps = await docker.exec(['ps', '-a', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Names}}'], { timeoutMs: 15_000 }).catch(() => null);
    for (const n of (ps?.stdout ?? '').split(/\s+/).filter(Boolean).filter(isOld)) {
      if (await removeBox(docker, n)) boxes++;
      else failed++;
    }
    // ★ 12-19 A 案: 置き場 (メモリの volume) は箱の後に消す (付けている箱があると消せない)
    const vs = await docker.exec(['volume', 'ls', '--filter', `label=${BOX_LABEL}`, '--format', '{{.Name}}'], { timeoutMs: 15_000 }).catch(() => null);
    for (const n of (vs?.stdout ?? '').split(/\s+/).filter(Boolean).filter((v) => v.startsWith(VOLUME_PREFIX) && isOld(v))) {
      if (await removeVolume(docker, n)) volumes++;
      else failed++;
    }
  }
  if (fs.existsSync(root)) {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(root, e.name);
      try {
        if (now - fs.lstatSync(p).mtimeMs <= olderThanMs) continue;
        removeWorkDir(p, root);
        dirs++;
      } catch { failed++; }
    }
  }
  return { boxes, volumes, dirs, failed };
}

const SPEC = {
  type: 'function' as const,
  function: {
    name: 'run_python',
    description: [
      'Python の台本を箱の中で動かす。表 (xlsx)・グラフ (png)・スライド (pptx) などのファイル作りやデータの加工に使う。',
      '作業の場所は /work (ここに保存したファイルは、答えと一緒に部屋に出る)。箱はネットにつながらない・1 回ごとに新しい (変数は残らない、/work のファイルは残る)。',
      '使える部品: openpyxl, python-pptx, matplotlib, pandas, python-docx (Word), fpdf2 (PDF), jpholiday (日本の祝日), qrcode (QR コード)。部品は取り寄せられない (pip は使えない)。データは台本の中に書いて渡すか、部屋の添付なら put_file_in_work で /work に置いてから読む。',
      'グラフの字は最初から日本語の字 (IPAexGothic) になっている。PDF の日本語は fpdf2 で add_font("IPAexG", fname="/usr/share/fonts/opentype/ipaexfont-gothic/ipaexg.ttf") してから使う。',
      '表の合計などを式にするときは openpyxl でセルに "=SUM(B2:B6)" のような文字を入れる (pandas の to_excel では値になる)。',
      '直すときは同じ名前で上書きする (/work に残ったファイルは全部部屋に出る)。',
      '失敗したら出力のエラーを読んで直し、もう一度動かす。',
    ].join(''),
    parameters: { type: 'object', properties: { code: { type: 'string', description: 'Python の台本の全文' } }, required: ['code'] },
  },
};
/**
 * ★ 12-20 スキルの段階 1 の測り (docs/18 §4.10): 道具の説明から、スキルに移せる 2 文 (PDF の字・式) を外した形。
 * 外すのは (a) 説明の文だけ。(b) formulaNotes・(c) PDF_NO_GLYPH の書き添えは残す
 */
export const SPEC_HINT_SENTENCES = [
  'PDF の日本語は fpdf2 で add_font("IPAexG", fname="/usr/share/fonts/opentype/ipaexfont-gothic/ipaexg.ttf") してから使う。',
  '表の合計などを式にするときは openpyxl でセルに "=SUM(B2:B6)" のような文字を入れる (pandas の to_excel では値になる)。',
];
const SPEC_NO_HINTS = { ...SPEC, function: { ...SPEC.function, description: SPEC_HINT_SENTENCES.reduce((d, h) => d.replace(h, ''), SPEC.function.description) } };
/** 箱の中の日本語の字のファイル (PDF に使う) */
const IPAEX_TTF = '/usr/share/fonts/opentype/ipaexfont-gothic/ipaexg.ttf';
/** fpdf2 が「この字はその字体に無い」で落ちたときの文 */
const PDF_NO_GLYPH = /FPDFUnicodeEncodingException|outside the range of characters supported by the font/;
/** テストが道具の説明と数える台本を見るため */
export const SPEC_FOR_TEST = { description: SPEC.function.description, inspect: INSPECT, descriptionNoHints: SPEC_NO_HINTS.function.description };

/**
 * ★ 12-19 案 C (小野さん「A,B,C とも」): 依頼が「式で」作ってほしいと言っているか。10 問の 4 で Gemma 26B が「式で」を落として値だけを書いた。
 * 「株式」「方式」「形式」などの「式」は拾わない
 */
export function wantsFormula(request: string): boolean {
  return /数式|計算式|関数で|=SUM/i.test(request) || /(?<![株方形正様儀公新旧図等洋和略書型要格])式[でにを]/.test(request);
}
function formulaNotes(info: WorkInfo | null): string[] {
  if (!info?.formulas) return [];
  return Object.entries(info.formulas).filter(([, c]) => c === 0).map(([n]) => `★ 依頼は合計などを式で、と言っていますが、${n} に式がありません (値だけ)。openpyxl でセルに "=SUM(B2:B6)" のような文字を入れて、同じ名前で作り直すこと`);
}

/**
 * ★ 12-19 依頼の言葉から、作るファイルの種類を拾う (CLI の試しで Gemma 26B が 3/3、pandas が無くて 1 回目に落ちた後、
 * xlsx を黙って落とし pptx と png だけ作った)。拾った種類が /work に無ければ run_python の結果に書き添える。
 * ★ 監査 1 周目: 「この pdf の合計」「グラフを見ると」まで拾っていた → 作る言葉がある依頼だけ
 */
const KINDS: Array<[string, RegExp]> = [
  ['xlsx', /xlsx|エクセル|Excel|表計算|表に|表と|表を作/i],
  ['png', /png|グラフ|図にして/i],
  ['pptx', /pptx|パワポ|PowerPoint|スライド/i],
  ['docx', /docx|ワード|Word 文書|Word で/i],
  ['csv', /csv/i],
  ['pdf', /pdf/i],
];
const MAKE = /作って|作成|にして|まとめて|出力|書き出|化して|保存して|ファイルで|ファイルに/;
/** 依頼の中の「.拡張子」(後ろに日本語の助詞が直に続いてもよい) */
const EXT_IN_TEXT = /\.[A-Za-z0-9]{2,5}(?![A-Za-z0-9])/g;
/** 名前の字 (幹) */
const NAME_CHARS = /[\p{L}\p{N}_\-()（）]+$/u;
/**
 * 名前の直後がこの言い方なら「作る物」。★ 監査 4 周目: 元のファイルに続く言い方 (変換・グラフ化・集計…) は数が多く並べきれないので、
 * 逆に「作る言い方」だけを決め、ほかは全部「元のファイル」とする
 */
const OUTPUT_AFTER = /^\s*(?:を作|を作成|として|という名前|って名前|の名前で|で保存|に保存|に出力|に書き出|にまとめ)/;
/**
 * ★ 監査 3・4 周目: 依頼に出てくる名前のうち「元のファイル」を返す (「月別売上.xlsx を作って」の名前は出来上がりなので返さない)。
 * 「.拡張子」を 1 つずつ見る (空白なしで「売上.xlsxを元に集計.xlsxを作って」と続けても 2 つに分ける)。
 * extStart は「.拡張子」の位置 (種類から外すときに、前の言葉ごと消さないため)
 */
function sourceFiles(request: string): Array<{ name: string; extStart: number; end: number }> {
  const out: Array<{ name: string; extStart: number; end: number }> = [];
  let prevEnd = 0;
  for (const m of request.matchAll(EXT_IN_TEXT)) {
    const extStart = m.index ?? 0;
    const end = extStart + m[0].length;
    const stem = NAME_CHARS.exec(request.slice(prevEnd, extStart))?.[0] ?? '';
    prevEnd = end;
    if (!stem || OUTPUT_AFTER.test(request.slice(end))) continue;
    out.push({ name: `${stem}${m[0]}`.toLowerCase(), extStart, end });
  }
  return out;
}
export function wantedKinds(request: string): string[] {
  if (!MAKE.test(request)) return [];
  // ★ 監査 2・3 周目: 「売上.xlsx を元にグラフを作って」の xlsx は元の物 → 元のファイルの「.拡張子」だけ消して数える
  let text = request;
  for (const s of sourceFiles(request).reverse()) text = text.slice(0, s.extStart) + ' ' + text.slice(s.end);
  return KINDS.filter(([, re]) => re.test(text)).map(([k]) => k);
}

/**
 * ★ 12-19 答えに出てくるファイルの名前のうち、出来ていない物 (作ったつもりで書くのを見つける)。
 * ★ 監査 1 周目: 日本語は語の間に空白が無いので「表は売上.xlsx」のように前の言葉ごと拾う → 出来たファイル名で終わっていれば「ある」。
 *   見る拡張子は kinds (依頼にある種類と出来たファイルの種類) だけ・URL の中は見ない
 */
export function claimedButMissing(answer: string, made: string[], kinds: string[], request = ''): string[] {
  // ★ 監査 2 周目: 拡張子は英数字だけ (「売上.まとめ」で空の選択肢になり「完了です.」を拾った)
  const exts = new Set([...kinds, ...made.map((n) => path.extname(n).slice(1))].map((k) => k.toLowerCase()).filter((k) => /^[a-z0-9]+$/.test(k)));
  if (!exts.size) return [];
  // ★ 監査 2 周目: 拡張子の後ろに助詞が直に続く「sales.xlsxを」も拾う (後ろの見張りは英数字だけ)
  const re = new RegExp(`[\\p{L}\\p{N}_\\-.()（）]+\\.(?:${[...exts].join('|')})(?![A-Za-z0-9])`, 'giu');
  const text = answer.replace(/https?:\/\/\S+/g, ' ');
  const lower = made.map((n) => n.toLowerCase());
  // ★ 監査 2・3 周目: 依頼に出てくる「元のファイル」は「作った」と言っていない (「その名前で作って」の名前は外さない)
  const given = sourceFiles(request).map((s) => s.name);
  const out: string[] = [];
  for (const m of text.matchAll(re)) {
    const n = m[0];
    // ★ 監査 3 周目: 名前の幹が無い「（.xlsx」「形式は.xlsx」は形式の話 (「.」の直前が括弧か助詞)
    const stem = n.slice(0, n.lastIndexOf('.'));
    if (!stem || /(?:[(（はがのをにでもとや]|拡張子|形式|ファイル)$/.test(stem)) continue;
    // 出来た名前で終わる / 空白 (全角も) や括弧つきの名前 (「売上 集計.xlsx」「sales (1).xlsx」) の後ろ半分
    if (lower.some((h) => n.toLowerCase().endsWith(h) || new RegExp(`\\s${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'u').test(h))) continue;
    if (given.some((g) => n.toLowerCase().endsWith(g) || g.endsWith(n.toLowerCase()))) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}
export function missingFilesNote(missing: string[], made: string[]): string {
  if (!missing.length) return '';
  return `\n\n※ ハーネスより: 上の答えに出てくる ${missing.join('、')} は出来ていません。出来たファイル: ${made.length ? made.join('、') : 'なし'}`;
}

export interface ShellLogEntry { at: string; workDir: string; name: string; step: number; code: string; exitCode: number | null; ms: number; timedOut: boolean; stdoutChars: number; stderrChars: number; truncated: boolean; removeFailed: boolean; /** ★ 終わった時点で /work が一杯だった */ workFull: boolean }
/** 1 便の箱の様子 (runLocalReal が読む) */
export interface ShellState { ran: number; removeFailed: boolean; /** ★ 12-30 走っている run_python (止めるボタンで抜けた後、置き場を片づける前に待つ) */ running?: Promise<unknown> }

function cut(s: string, n: number): string { return s.length > n ? `${s.slice(0, n)}\n…(${s.length - n} 字を省いた)` : s; }

/** 橋にシェルの道具 run_python を足す (③ にだけ渡す。run_python は橋に渡さず箱で動かす)。置き場は最初の 1 回で開く */
export function withShell(bridge: Bridge, o: { ws: Workspace; docker?: DockerRunner; image?: string; limits?: BoxLimits; log?: (e: ShellLogEntry) => void; wanted?: string[]; /** ★ 案 C: 依頼が「式で」と言っている */ wantFormula?: boolean; state?: ShellState; /** ★ 12-20 false なら説明の 2 文を外す (スキルの測り) */ specHints?: boolean; /** ★ 12-30 止めるボタンの合図 (runInBox に渡す) */ signal?: AbortSignal }): Bridge {
  let step = 0;
  const lim = o.limits ?? DEFAULT_LIMITS;
  const docker = o.docker ?? realDocker;
  return {
    ...bridge,
    specs: [...bridge.specs, o.specHints === false ? SPEC_NO_HINTS : SPEC],
    call(name, args) {
      const p = callOne(name, args);
      // ★ 12-30 止めるボタン: ループは走っている道具を待たずに抜けるので、置き場を片づける前に箱が止まり終わるのを待てるよう覚えておく
      if (name === 'run_python' && o.state) o.state.running = p.catch(() => undefined);
      return p;
    },
  };
  async function callOne(name: string, args: Record<string, unknown>): Promise<string> {
      if (name !== 'run_python') return bridge.call(name, args);
      const code = typeof args.code === 'string' ? args.code : '';
      if (!code.trim()) return 'エラー: code (Python の台本) が空です';
      if (o.state?.removeFailed || o.ws.broken) return 'エラー: 前の箱を止められなかったので、この依頼ではもう箱を動かしません';
      if (step >= MAX_RUNS) return `エラー: この依頼では箱をもう ${MAX_RUNS} 回動かしました。いま /work にある物で答えること`;
      try {
        await openWorkspace(o.ws, { docker, image: o.image, limits: lim });
      } catch (err) {
        return `エラー: 作業の置き場を作れませんでした (${err instanceof Error ? err.message : String(err)})`;
      }
      step++;
      if (o.state) o.state.ran++;
      let r: BoxRun;
      try {
        r = await runInBox({ code, ws: o.ws, step, docker, image: o.image, limits: lim, ...(o.signal ? { signal: o.signal } : {}) });
      } catch (err) {
        if ((err as { removeFailed?: boolean }).removeFailed && o.state) o.state.removeFailed = true;
        return `エラー: 箱を動かせませんでした (${err instanceof Error ? err.message : String(err)})`;
      }
      if (r.removeFailed && o.state) o.state.removeFailed = true;
      const info = await inspectWork(o.ws, docker);
      const full = workFull(info);
      o.log?.({ at: new Date().toISOString(), workDir: path.basename(o.ws.dir), name: r.name, step, code, exitCode: r.exitCode, ms: r.ms, timedOut: r.timedOut, stdoutChars: r.stdout.length, stderrChars: r.stderr.length, truncated: r.truncated, removeFailed: r.removeFailed, workFull: full });
      const names = info ? info.files.map(([n]) => n) : [];
      const files = info ? info.files.map(([n, s]) => `${n} (${s} バイト)`) : ['(読めませんでした)'];
      const missing = info ? (o.wanted ?? []).filter((k) => !names.some((n) => n.toLowerCase().endsWith(`.${k}`))) : [];
      return [
        r.timedOut ? `時間切れで止めました (${Math.round(r.ms / 1000)} 秒)`
          : r.exitCode === 137 ? `終了コード: 137 (${(r.ms / 1000).toFixed(1)} 秒) — メモリの上限 (${lim.memory}、/work に書いた分も入る) を超えたか、殺されました。データを小さく分けるなどして直すこと`
          : `終了コード: ${r.exitCode} (${(r.ms / 1000).toFixed(1)} 秒)`,
        r.stdout ? `--- 出力 ---\n${cut(r.stdout, 1_500)}` : '',
        r.stderr ? `--- エラー出力 ---\n${cut(r.stderr, 1_500)}` : '',
        `--- /work のファイル ---\n${files.length ? files.join('\n') : '(なし)'}`,
        full ? `★ /work が一杯です (${mb(lim.diskBytes)}・${lim.diskEntries} 個まで)。書けなかった物があるはずです。要らないファイルを台本で消すか、小さく作り直すこと` : '',
        ...missing.map((k) => `★ 依頼にある ${k} のファイルがまだ /work にありません。作れないなら、答えにそう書くこと`),
        ...(o.wantFormula ? formulaNotes(info) : []),
        // ★ 12-19 2 周目: fpdf2 の既定の字 (Helvetica) に日本語が無くて落ちると、Gemma 26B は日本語を英語に書き換えて逃げた
        PDF_NO_GLYPH.test(r.stderr) ? `★ PDF の字に日本語がありません。英語に書き換えず、pdf.add_font("IPAexG", fname="${IPAEX_TTF}") と pdf.set_font("IPAexG", size=12) で日本語の字を使って作り直すこと` : '',
        r.removeFailed ? '★ 箱を止められませんでした。この依頼ではもう箱を動かせず、ファイルも部屋に出しません。答えにそう書くこと' : '',
      ].filter(Boolean).join('\n');
  }
}

/** 記録を 1 行足す (repo の外・本人だけ) */
export function appendShellLog(e: ShellLogEntry, file = shellLogPath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  restrictDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`, { encoding: 'utf8', mode: 0o600 });
}
