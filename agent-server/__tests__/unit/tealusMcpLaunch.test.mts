/**
 * tealus の道具 (tealus-mcp) の起こし方 (2026-12-04 性能の改善ループ 2 周目 A、小野さん判断)
 *
 * ★ 以前は依頼のたびに `npx -y <版>` で起こしていた。測ると起動 4.4 秒のうち約 3.3 秒が npx を通すだけの時間で、
 *   tealus は「付くまで待つ」指定なので、そのまま最初の 1 手の遅れになっていた (直接 node で起こすと 1.1 秒)。
 *   起動時に 1 回だけ npx の手元の写しの場所を調べ、次からは node で直接起こす。調べがつかなければ今までどおり npx。
 */
import path from 'node:path';
import { TEALUS_MCP_PACKAGE } from '../../src/lib/mcpPackages.mts';
import { entryFromNpxBinDir, pinnedVersion, tealusMcpLaunch, setTealusMcpEntryForTest, npxWarmArgs } from '../../src/lib/tealusMcpLaunch.mts';

const BIN = path.join('C:', 'cache', '_npx', 'abc', 'node_modules', '.bin');
const PKG_DIR = path.join('C:', 'cache', '_npx', 'abc', 'node_modules', 'tealus-mcp');
const fsOf = (files: Record<string, string>) => ({
  existsSync: (p: string) => p in files,
  readFileSync: (p: string) => files[p],
});

describe('pinnedVersion', () => {
  it('固定した版 (#v0.22.0 の形) から数字を取る', () => {
    expect(pinnedVersion('github:gamasenninn/tealus-mcp#v0.22.0')).toBe('0.22.0');
    expect(pinnedVersion('tealus-mcp')).toBeNull();
  });
});

describe('entryFromNpxBinDir — npx の手元の写しから、直接起こすファイルを決める', () => {
  const pkg = (version: string) => JSON.stringify({ name: 'tealus-mcp', version, bin: { 'tealus-mcp': 'src/index.js' } });
  const entry = path.join(PKG_DIR, 'src', 'index.js');

  it('版が固定と同じで、起こすファイルがあれば、その場所を返す', () => {
    const files = { [path.join(PKG_DIR, 'package.json')]: pkg('0.22.0'), [entry]: '' };
    expect(entryFromNpxBinDir(BIN, '0.22.0', fsOf(files))).toBe(entry);
  });

  it('★ 版が違えば使わない (古い写しを起こして、道具が黙って古くならないように)', () => {
    const files = { [path.join(PKG_DIR, 'package.json')]: pkg('0.21.0'), [entry]: '' };
    expect(entryFromNpxBinDir(BIN, '0.22.0', fsOf(files))).toBeNull();
  });

  it('写しが無い・起こすファイルが無い・中身が壊れている・.bin の形でないときは null (npx に戻る)', () => {
    expect(entryFromNpxBinDir(BIN, '0.22.0', fsOf({}))).toBeNull();
    expect(entryFromNpxBinDir(BIN, '0.22.0', fsOf({ [path.join(PKG_DIR, 'package.json')]: pkg('0.22.0') }))).toBeNull();
    expect(entryFromNpxBinDir(BIN, '0.22.0', fsOf({ [path.join(PKG_DIR, 'package.json')]: '{', [entry]: '' }))).toBeNull();
    expect(entryFromNpxBinDir(path.join('C:', 'somewhere'), '0.22.0', fsOf({}))).toBeNull();
  });
});

describe('tealusMcpLaunch', () => {
  afterEach(() => setTealusMcpEntryForTest(null));

  it('調べがついていないうちは、今までどおり npx で起こす', () => {
    expect(tealusMcpLaunch()).toEqual({ command: 'npx', args: ['-y', TEALUS_MCP_PACKAGE] });
  });

  it('調べがついたら node で直接起こす', () => {
    setTealusMcpEntryForTest(__filename);   // 実在するファイルなら何でもよい
    expect(tealusMcpLaunch()).toEqual({ command: process.execPath, args: [__filename] });
  });

  it('★ 調べたあとで写しが消えていたら npx に戻る (npm の掃除で消えることがある)', () => {
    setTealusMcpEntryForTest(path.join(__dirname, 'no-such-file.js'));
    expect(tealusMcpLaunch()).toEqual({ command: 'npx', args: ['-y', TEALUS_MCP_PACKAGE] });
  });
});

/**
 * 2026-12-07 サポート班から (採用者#2): npx の手元の写しが作りかけだと、依頼のたびに取り込みが 60 秒を越え、
 *   途中で打ち切られてまた最初から、をくり返す。tealus は起動時に取り込むが、filesystem の道具は毎回 npx のままだった
 */
describe('npxWarmArgs: 起動時に取り込んでおく道具', () => {
  test('★ 道具そのものは起こさず、取り込みだけを最後まで流す形', () => {
    expect(npxWarmArgs('@modelcontextprotocol/server-filesystem@2026.1.14'))
      .toEqual(['exec', '-y', '--package=@modelcontextprotocol/server-filesystem@2026.1.14', '--', 'node', '-p', 'process.env.PATH']);
  });
});
