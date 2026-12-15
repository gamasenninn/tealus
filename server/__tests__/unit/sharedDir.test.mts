/**
 * 包みをまたぐ部品は repo 直下の shared/ にだけ置く (2026-12-15、構造の見直し 17・案 B、docs/03「パッケージの間」)
 *
 * ★ それまでは 2 つのやり方が混ざっていた: 写しを置いて文字で比べる (jsonText・localNetworkHint) と、
 *   本体のファイルを直接読んで Dockerfile で名指しで足す (honorific・glossaryRanker の役職語の表)。
 * ★ 別のプロセス同士の約束 (便の id・班の名前・添付の形・since の数え方) は shared/ に置かない。
 *   写し + copiesAcrossPackages.test.mts の突き合わせのまま (プロセスは別々に起こし直されるので)。
 * ★★ CI は docker build をしないので、Dockerfile の `COPY shared/` の漏れはここでしか捕まらない
 *   (fable の監査 12-15: 足す所は本体の 2 段・rtc の束ねる段・agent-server の 4 か所)。
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '../../..');
const SHARED = path.join(REPO, 'shared');
const PKGS = ['server', 'client', 'dashboard', 'agent-server', 'rtc-server', 'courier']
  .filter((p) => fs.existsSync(path.join(REPO, p, 'package.json')));

/** 包みの外を相対で読んでよい例外 (shared/ 以外)。★ 理由つき・使われなくなったら消す (下のテストが落ちる) */
const CROSS_EXCEPTIONS = new Map<string, string>([
  ['agent-server/src/lib/doctorDeep.mts → server', 'doctor は手元でしか動かない確かめの道具。本体の migration・トリガーの読み方をそのまま使う'],
  ['agent-server/src/lib/doctorBackup.mts → server', '同上 (バックアップの記録の読み方)'],
  ['rtc-server/tts-speak.mts → agent-server', '古い読み上げの道。使っているかを小野さんに聞く件 (構造の見直し D)。test.yml が agent-server の依存も入れている'],
]);

const SKIP = new Set(['node_modules', 'dist', 'build', '.git', 'coverage', 'logs', 'public', 'tts_samples']);
function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(m?ts|m?js|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}
function specifiersOf(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(/^\s*(?:import|export)[\s\S]*?from\s+['"]([^'"]+)['"]/gm)) out.push(m[1]);
  for (const m of src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) out.push(m[1]);
  for (const m of src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  return out;
}
const isRelative = (s: string) => s.startsWith('./') || s.startsWith('../');
const rel = (abs: string) => path.relative(REPO, abs).split(path.sep).join('/');
const pkgOf = (abs: string): string | null =>
  PKGS.find((p) => abs.startsWith(path.join(REPO, p) + path.sep)) ?? null;
const inShared = (abs: string) => abs.startsWith(SHARED + path.sep);

describe('shared/ の決まり', () => {
  const files = walk(SHARED);

  it('shared/ に部品がある (0 なら空振り)', () => {
    expect(files.length).toBeGreaterThanOrEqual(4);
  });

  it('★ shared/ の中は .mts で、shared/ の外を何も読まない (node: も npm の部品も不可。画面のブラウザも読むため)', () => {
    const bad: string[] = [];
    for (const f of files) {
      if (!f.endsWith('.mts')) bad.push(`${rel(f)}: .mts でない`);
      for (const s of specifiersOf(f)) {
        if (!isRelative(s)) { bad.push(`${rel(f)} → '${s}'`); continue; }
        if (!inShared(path.resolve(path.dirname(f), s))) bad.push(`${rel(f)} → '${s}' (shared/ の外)`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('★ 移した部品の写しが包みに残っていない', () => {
    for (const p of ['honorific.mts', 'jsonText.mts', 'localNetworkHint.mts', 'roleAliases.mts']) {
      expect([p, fs.existsSync(path.join(SHARED, p))]).toEqual([p, true]);
    }
    const gone = [
      'server/src/services/honorific.mts',
      'agent-server/src/lib/jsonText.mts',
      'courier/src/jsonText.mts',
      'client/src/services/localNetworkHint.ts',
      'rtc-server/src/localNetworkHint.ts',
    ];
    expect(gone.filter((p) => fs.existsSync(path.join(REPO, p)))).toEqual([]);
  });
});

describe('包みが自分の外を読むのは shared/ だけ', () => {
  const crossings: { key: string; from: string; spec: string }[] = [];
  for (const pkg of PKGS) {
    for (const f of walk(path.join(REPO, pkg))) {
      for (const s of specifiersOf(f)) {
        if (!isRelative(s)) continue;
        const abs = path.resolve(path.dirname(f), s);
        if (abs.startsWith(path.join(REPO, pkg) + path.sep) || inShared(abs)) continue;
        crossings.push({ key: `${rel(f)} → ${pkgOf(abs) ?? rel(abs)}`, from: rel(f), spec: s });
      }
    }
  }

  it('★ shared/ 以外へ出るのは例外の表にあるものだけ', () => {
    const bad = crossings.filter((c) => !CROSS_EXCEPTIONS.has(c.key)).map((c) => `${c.key} ('${c.spec}')`);
    expect([...new Set(bad)]).toEqual([]);
  });

  it('例外の表に書いた組が実際に使われている (使われない例外を残さない)', () => {
    const used = new Set(crossings.map((c) => c.key));
    for (const k of CROSS_EXCEPTIONS.keys()) expect([k, used.has(k)]).toEqual([k, true]);
  });
});

describe('★★ Dockerfile: shared/ を読む包みを写す段は shared/ も写す (CI は docker build をしない)', () => {
  /** 包みのソース (テストを除く) が shared/ を読んでいるか */
  const usesShared = (pkg: string) => walk(path.join(REPO, pkg))
    .filter((f) => !f.includes(`${path.sep}__tests__${path.sep}`))
    .some((f) => specifiersOf(f).some((s) => isRelative(s) && inShared(path.resolve(path.dirname(f), s))));

  /** Dockerfile を段 (FROM ごと) に分け、段ごとの COPY の元 (--from を除く) を返す */
  function stages(dockerfile: string): { name: string; sources: string[] }[] {
    const out: { name: string; sources: string[] }[] = [];
    for (const line of fs.readFileSync(dockerfile, 'utf8').split(/\r?\n/)) {
      const from = line.match(/^\s*FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i);
      if (from) { out.push({ name: from[2] ?? from[1], sources: [] }); continue; }
      const m = line.match(/^\s*COPY\s+(?!--from)(.+)$/i);
      if (!m || !out.length) continue;
      const parts = m[1].trim().split(/\s+/).filter((p) => !p.startsWith('--'));
      out[out.length - 1].sources.push(...parts.slice(0, -1).map((p) => p.replace(/^\.\//, '').replace(/\/$/, '')));
    }
    return out;
  }

  const dockerfiles = ['server', 'agent-server', 'rtc-server']
    .map((d) => path.join(REPO, d, 'Dockerfile')).filter((f) => fs.existsSync(f));

  it('shared/ を読む包みがある (無ければ空振り)', () => {
    expect(PKGS.filter(usesShared).length).toBeGreaterThan(0);
  });

  it('★ 包みのソースを丸ごと写す段で、その包みが shared/ を読むなら COPY shared/ がある', () => {
    const missing: string[] = [];
    for (const df of dockerfiles) {
      for (const st of stages(df)) {
        for (const src of st.sources) {
          if (!PKGS.includes(src) || !usesShared(src)) continue;
          if (!st.sources.includes('shared')) missing.push(`${rel(df)} の段 ${st.name} (${src}/ を写すが shared/ が無い)`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
