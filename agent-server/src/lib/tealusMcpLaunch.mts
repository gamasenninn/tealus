/**
 * tealus の道具 (tealus-mcp) の起こし方を決める (2026-12-04 性能の改善ループ 2 周目 A、小野さん判断)。
 *
 * ★ 依頼のたびに `npx -y <版>` で起こすと、起動 4.4 秒のうち約 3.3 秒が npx を通すだけの時間になる
 *   (12-04 14:37 の実測。直接 node で起こすと 1.0〜1.2 秒)。tealus は「付くまで待つ」指定なので、
 *   この 3 秒がそのままどの依頼にも乗っていた。
 * - agent-server の起動時に 1 回だけ、npx の手元の写しの場所を調べる (`warmTealusMcpLaunch`)。
 *   これは upgrade-guide が手でやらせている「先に 1 回流して取っておく」も兼ねる
 * - 調べがつけば、次からは node で直接起こす。つかない・版が違う・写しが消えた、のどれでも今までどおり npx
 * - 版を決める場所は変えない (lib/mcpPackages.mts の 1 か所)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TEALUS_MCP_PACKAGE } from './mcpPackages.mts';
import { logger } from './logger.mts';

const PKG_NAME = 'tealus-mcp';
let entry: string | null = null;

interface FsLike {
  existsSync(p: string): boolean;
  readFileSync(p: string, enc: 'utf8'): string;
}

/** 固定した版 (`…#v0.22.0`) の数字。形が違えば null (そのときは直接起こさない) */
export function pinnedVersion(spec: string = TEALUS_MCP_PACKAGE): string | null {
  const m = /#v(\d+\.\d+\.\d+)$/.exec(spec);
  return m ? m[1] : null;
}

/**
 * npx が PATH の先頭に足す `<写し>/node_modules/.bin` から、直接起こすファイルを決める。
 * 版が固定と違う・ファイルが無い・読めないときは null
 */
export function entryFromNpxBinDir(binDir: string, version: string, io: FsLike = fs): string | null {
  if (path.basename(binDir) !== '.bin') return null;
  const pkgDir = path.join(path.dirname(binDir), PKG_NAME);
  const pkgJson = path.join(pkgDir, 'package.json');
  try {
    if (!io.existsSync(pkgJson)) return null;
    const pkg = JSON.parse(io.readFileSync(pkgJson, 'utf8')) as { version?: string; bin?: string | Record<string, string>; main?: string };
    if (pkg.version !== version) return null;
    const rel = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.[PKG_NAME] ?? pkg.main);
    if (!rel) return null;
    const file = path.join(pkgDir, rel);
    return io.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

/** いまの起こし方。調べがついていて写しが残っていれば node で直接、そうでなければ npx */
export function tealusMcpLaunch(): { command: string; args: string[] } {
  if (entry && fs.existsSync(entry)) return { command: process.execPath, args: [entry] };
  return { command: 'npx', args: ['-y', TEALUS_MCP_PACKAGE] };
}

/** npx に写しを用意させるだけの引数 (道具そのものは起こさない。PATH を 1 行出して終わる) */
export function npxWarmArgs(spec: string): string[] {
  return ['exec', '-y', `--package=${spec}`, '--', 'node', '-p', 'process.env.PATH'];
}

/**
 * tealus 以外の、毎回 npx で起こす道具 (filesystem) の写しを、起動時に最後まで取り込んでおく (2026-12-07)。
 * ★ 写しが作りかけだと、依頼のたびに取り込みが起動の待ち (60 秒) を越え、打ち切られてまた最初から、をくり返す
 *   (採用者#2 の tealus-mcp で起きた)。ここは待ちの外で、最後まで流す。起こし方は変えない (npx のまま)。失敗しても投げない
 */
export function warmNpxPackage(spec: string): Promise<void> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('npm', npxWarmArgs(spec), { shell: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve());
    child.on('close', (code) => {
      const ms = Date.now() - started;
      if (code === 0) logger.info(`[mcpWarm] ${spec} の写しを確かめました (${ms}ms)`);
      else logger.warn(`[mcpWarm] ${spec} を取り込めませんでした (code=${code}、${ms}ms)。道具が付かないときは、手で npx -y ${spec} を最後まで流してください`);
      resolve();
    });
  });
}

/**
 * 起動時に 1 回呼ぶ。npx に写しを用意させ (無ければここで取り込まれる)、その場所を覚える。
 * 失敗しても投げない (npx のままで動く)。最後まで流す (途中で止めると写しが壊れる。2026-10-31)
 */
export function warmTealusMcpLaunch(): Promise<void> {
  const version = pinnedVersion();
  if (!version) return Promise.resolve();
  const started = Date.now();
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('npm', npxWarmArgs(TEALUS_MCP_PACKAGE), {   // ★ 引用符の要る式を渡さない (shell が引用符を落とす)
      shell: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', () => resolve());
    child.on('close', () => {
      const binDir = (out.trim().split(/\r?\n/).pop() ?? '').split(path.delimiter)[0] ?? '';
      entry = entryFromNpxBinDir(binDir, version);
      logger.info(entry
        ? `[tealusMcp] 直接起こします (v${version}、調べに ${Date.now() - started}ms)`
        : `[tealusMcp] 手元の写しが見つからないので npx で起こします (v${version})`);
      resolve();
    });
  });
}

/** テスト用 */
export function setTealusMcpEntryForTest(file: string | null): void {
  entry = file;
}
