/**
 * npm run upgrade の判断 (docs/upgrade-guide.md「まとめて更新する」、2026-12-25)。
 * 走らせる側は scripts/upgrade.mts。ここは文字だけを見る (テストしやすいよう git・npm・pg・Docker に触らない)
 *
 * ★ .env は名前だけを扱う。値は返さない・組み立てる文に入れない
 */

export interface UpgradeArgs {
  to: string | null;
  from: string | null;
  skipBackup: boolean;
  noBuild: boolean;
  /** ② の切り替えの後に、行き先の版のコマンドとして起こし直されたとき (人は付けない) */
  resumed: boolean;
  /** 前の回で最後まで済んでいても、もう一度頭から流す */
  again: boolean;
  unknown: string[];
}

export function parseUpgradeArgs(argv: string[]): UpgradeArgs {
  const a: UpgradeArgs = { to: null, from: null, skipBackup: false, noBuild: false, resumed: false, again: false, unknown: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--skip-backup') a.skipBackup = true;
    else if (x === '--no-build') a.noBuild = true;
    else if (x === '--resumed') a.resumed = true;
    else if (x === '--again') a.again = true;
    else if ((x === '--to' || x === '--from') && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      a[x === '--to' ? 'to' : 'from'] = argv[++i];
    } else a.unknown.push(x);
  }
  return a;
}

const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;

/** 版の数で比べる (a が後なら正)。vX.Y.Z の形でなければ 0 扱いにはせず、呼ぶ側で形を確かめる */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION.exec(a)!.slice(1).map(Number);
  const pb = VERSION.exec(b)!.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** いちばん新しい vX.Y.Z のタグ (★ 文字順ではなく版の数で。rc などの形は選ばない) */
/** 前の回が最後まで済んだ印 (.upgrade-done) に書いた版と、今の位置が同じなら何もしない */
export function alreadyDone(o: { exactTag: string; to: string; doneTag: string | null; resumed: boolean; again: boolean }): boolean {
  return !o.resumed && !o.again && !!o.exactTag && o.exactTag === o.to && o.doneTag === o.to;
}

export function pickLatestTag(tags: string[]): string | null {
  const ok = tags.map((t) => t.trim()).filter((t) => VERSION.test(t));
  if (!ok.length) return null;
  return ok.sort(compareVersions)[ok.length - 1];
}

const isLock = (f: string) => f === 'package-lock.json' || f.endsWith('/package-lock.json');

/**
 * 手元で直したファイル (git が追っているもの) を、切り替えで変わるファイルと突き合わせる。
 *   blocking: 重なる (止める) / locks: 重なる package-lock.json (今の版の形に戻してから切り替える) / others: 重ならない (名前を出して進む)
 */
export function judgeDirty(dirty: string[], changedBetween: string[]): { blocking: string[]; locks: string[]; others: string[] } {
  const changed = new Set(changedBetween);
  const r = { blocking: [] as string[], locks: [] as string[], others: [] as string[] };
  for (const f of dirty) {
    if (!changed.has(f)) { if (!isLock(f)) r.others.push(f); } // 重ならない lock は数えない (npm install が書き換えるだけ)
    else if (isLock(f)) r.locks.push(f);
    else r.blocking.push(f);
  }
  return r;
}

const ENV_LINE = /^\s*([A-Z][A-Z0-9_]*)\s*=/;

/** .env / .env.example の、コメントでない行の名前 (値は読まない) */
export function liveEnvNames(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = ENV_LINE.exec(line);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * 前の版の見本に無く今の見本に増えた名前のうち、.env に無いもの。前の版が分からなければ null (見比べない)
 * ★ 返すのは名前だけ
 */
export function addedEnvNames(beforeExample: string | null, afterExample: string, envText: string): string[] | null {
  if (beforeExample === null) return null;
  const before = new Set(liveEnvNames(beforeExample));
  const have = new Set(liveEnvNames(envText));
  return liveEnvNames(afterExample).filter((n) => !before.has(n) && !have.has(n));
}

export type MigrateState = 'pending' | 'up-to-date' | 'needs-baseline' | 'unreachable' | 'unknown';

/** migrate --status の印の行 `MIGRATE_STATUS {"state":…,"count":…}` を読む。無い・壊れている → unknown (写しは取る側に倒す) */
export function parseMigrateStatus(output: string): { state: MigrateState; count: number } {
  const line = output.split(/\r?\n/).find((l) => l.startsWith('MIGRATE_STATUS '));
  if (!line) return { state: 'unknown', count: 0 };
  try {
    const j = JSON.parse(line.slice('MIGRATE_STATUS '.length));
    const states: MigrateState[] = ['pending', 'up-to-date', 'needs-baseline', 'unreachable'];
    if (!states.includes(j.state)) return { state: 'unknown', count: 0 };
    return { state: j.state, count: Number.isFinite(j.count) ? j.count : 0 };
  } catch {
    return { state: 'unknown', count: 0 };
  }
}

/**
 * 本体が Docker の中で動いているか。★ DB の箱だけなら Docker でない
 * @param runningNames 動いている箱の名前 (docker が無い PC は null)
 */
export function serverRunsInDocker(runningNames: string[] | null, hasServerNodeModules: boolean): boolean {
  if (runningNames?.includes('tealus_server_prod')) return true;
  return !hasServerNodeModules;
}

export function isLocalHost(host: string): boolean {
  return ['', 'localhost', '127.0.0.1', '::1'].includes(host.trim());
}

export interface ContainerInfo {
  name: string;
  image: string;
  /** `docker ps --format {{.Ports}}` の文字 (例 `127.0.0.1:5432->5432/tcp`) */
  ports: string;
}

export type BackupMethod = { kind: 'container'; container: string } | { kind: 'local' } | { kind: 'none' };

/** DB の写しの取り方。DB が手元で、その口を出している Postgres の箱があれば箱の中の pg_dump (版が必ず合う)。名前でなく口で探す */
export function pickBackupMethod(o: { dbHost: string; dbPort: string; containers: ContainerInfo[] | null; hasLocalPgDump: boolean }): BackupMethod {
  if (isLocalHost(o.dbHost) && o.containers) {
    const port = o.dbPort.trim() || '5432';
    const re = new RegExp(`:${port}->`);
    const c = o.containers.find((x) => /postgres/i.test(x.image) && re.test(x.ports));
    if (c) return { kind: 'container', container: c.name };
  }
  return o.hasLocalPgDump ? { kind: 'local' } : { kind: 'none' };
}

/** 次に打つコマンド。Windows の PowerShell 5.1 は && が使えないので ; でつなぐ */
export function nextCommand(steps: string[], platform: string): string {
  return steps.join(platform === 'win32' ? '; ' : ' && ');
}

export interface ReportInput {
  ok: boolean;
  /** 止まった段 (済んだら null) */
  stage: string | null;
  from: string | null;
  to: string;
  /** 何か変えたか (コードの切り替え以降) */
  changed: boolean;
  /** 止まったときの「次に」「くわしく」など、upgrade が組み立てた行 */
  lines: string[];
  /** 止まらないが見ておいてほしいこと */
  notes: string[];
  /** 使っていないので飛ばした部品 */
  skipped: string[];
  /** ブランチから外れているか (タグへ切り替えた)。無ければ外れているとみなす */
  detached?: boolean;
  /** もう行き先の版で、前の回が最後まで済んでいた (何もしなかった) */
  already?: boolean;
}

const RESTART = '本体 → agent-server → rtc-server の順に再起動してください';

/** 結果の文 (画面とファイル)。★ upgrade が自分で組み立てた行だけ。子の出力は入れない */
export function formatReport(r: ReportInput): string[] {
  const out: string[] = [];
  if (r.ok && r.already) {
    return [
      `もう ${r.to} です (前の回で最後まで済んでいます)。何もしていません。前の回のあとにまだ再起動していなければ、本体 → agent-server → rtc-server の順に再起動してください`,
      '部品と画面を作り直したいときは npm run upgrade -- --again',
      '前の回の結果 (DB の写しの場所・.env に無い名前など) は upgrade-report.txt に残っています (消していなければ)',
    ];
  }
  const range = r.from ? `${r.from} → ${r.to}` : `→ ${r.to}`;
  if (r.ok) out.push(`更新が済みました (${range})。すぐに ${RESTART}`);
  else out.push(`${r.stage}で止まりました。${r.changed ? `コードは ${r.to} に切り替わっています` : 'まだ何も変えていません'}`);
  out.push(...r.lines);
  if (r.skipped.length) out.push(`使っていないので飛ばしました: ${r.skipped.join('・')}`);
  for (const n of r.notes) out.push(`確かめてください: ${n}`);
  // ★ ① で止まって何も変えていないときは、ノートの範囲やブランチの行は出さない (まだ何も起きていない)
  if (!r.ok && !r.changed) return out;
  out.push(r.from
    ? `${r.from} → ${r.to} のあいだの、アップグレードガイド「バージョン別の更新ノート」を読んでください (版ごとの手作業があります)`
    : `前の版が分からないので、設定の見比べとノートの範囲は出せません。前の版から ${r.to} までの「バージョン別の更新ノート」を読んでください`);
  if (r.detached !== false) out.push('タグへ切り替えたのでブランチから外れています (git pull は効きません。次も npm run upgrade を使ってください)');
  return out;
}
