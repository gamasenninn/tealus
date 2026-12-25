/**
 * npm run upgrade — 採用する人が 1 回で更新する (docs/upgrade-guide.md「まとめて更新する」、2026-12-25)
 *
 * ① 始める前の確かめ (何も変えない) → ② 行き先のタグへ切り替え (行き先の版のこのコマンドを起こし直す)
 * → ③ 部品の取り込み → ④ DB の写し → ⑤ migrate → ⑥ 画面の作り直し → ⑦ 設定の見比べ → 結果
 *
 * ★ 再起動はしない。止まったら戻さない (もう一度流せば頭から流し直して続く)
 * ★ 結果のファイルには、ここで組み立てた行だけを書く (git・npm・pg の出力は画面にだけ流す。鍵・口座名・手元の道が混じるため)
 * ★ .env は名前だけを見る。値を出すのは pg_dump に渡すときだけ (引数でなく環境変数で)
 * ★ 判断は scripts/upgradePlan.ts (文字だけ・試しつき)。ここは外の道具を起こす薄い部分
 */
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import {
  parseUpgradeArgs, pickLatestTag, judgeDirty, addedEnvNames, parseMigrateStatus,
  serverRunsInDocker, pickBackupMethod, nextCommand, formatReport, alreadyDone, type ContainerInfo, type ReportInput,
} from './upgradePlan.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = parseUpgradeArgs(process.argv.slice(2));
const P = process.platform;
const GUIDE = 'アップグレードガイド (docs/upgrade-guide.md)';

interface Out { status: number; stdout: string }

function run(cmd: string, argv: string[], opts: SpawnSyncOptions & { capture?: boolean } = {}): Out {
  const r = spawnSync(cmd, argv, {
    cwd: opts.cwd || ROOT,
    env: opts.env || process.env,
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    shell: opts.shell,
  });
  return { status: r.status ?? 1, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
}
const git = (...a: string[]): Out => run('git', a, { capture: true });

/** npm を起こす。★ Windows の Node 24 は npm.cmd を直に起こすと断るので、npm run の下なら npm の本体を node で起こす */
function npm(cwd: string, a: string[]): Out {
  const execpath = process.env.npm_execpath;
  if (execpath && /\.c?js$/.test(execpath)) return run(process.execPath, [execpath, ...a], { cwd });
  return run('npm', a, { cwd, shell: P === 'win32' });
}

let report: ReportInput = { ok: false, stage: '① 始める前の確かめ', from: args.from, to: args.to || '?', changed: args.resumed, detached: true, lines: [], notes: [], skipped: [] }; // ★ 起こし直された側は、もう切り替えた後

function finish(code: number): never {
  const lines = formatReport(report);
  console.log('\n' + lines.join('\n'));
  if (report.already) process.exit(code); // ★ 前の回の結果のファイルを上書きしない (その回だけの案内が入っている)
  try {
    fs.writeFileSync(path.join(ROOT, 'upgrade-report.txt'), String.fromCharCode(0xfeff) + lines.join(P === 'win32' ? '\r\n' : '\n') + '\n');
    console.log('(この結果は upgrade-report.txt にも残しました)');
  } catch { /* 残せなくても画面には出ている */ }
  process.exit(code);
}
function stop(stage: string, lines: string[]): never {
  report = { ...report, ok: false, stage, lines, detached: git('symbolic-ref', '-q', 'HEAD').status !== 0 };
  finish(1);
}
const exists = (rel: string) => fs.existsSync(path.join(ROOT, rel));

// ---------------------------------------------------------------- ①

if (args.unknown.length) stop('① 始める前の確かめ', [`知らない引数です: ${args.unknown.join(' ')}`, `使えるのは --to <版> / --from <版> / --skip-backup / --no-build / --again です。くわしく: ${GUIDE}「まとめて更新する」`]);

const major = Number(process.versions.node.split('.')[0]);
if (major < 24) stop('① 始める前の確かめ', [`Node の版が古いです (${process.versions.node})。24 以上にしてから、もう一度流してください`]);

if (git('rev-parse', '--is-inside-work-tree').stdout.trim() !== 'true') stop('① 始める前の確かめ', ['git の作業場所ではありません。Tealus を git clone した場所で流してください']);

if (!args.resumed) {
  console.log('[upgrade] タグを取り寄せます (作業場所のファイルは変えません)');
  if (run('git', ['fetch', '--tags', '--quiet']).status !== 0) stop('① 始める前の確かめ', ['タグを取り寄せられませんでした (git fetch --tags)。ネットワークと取り寄せ先を確かめて、もう一度流してください']);
}

const tags = git('tag', '-l', 'v*').stdout.split(/\r?\n/).filter(Boolean);
const to = args.to || pickLatestTag(tags);
if (!to || !tags.includes(to)) stop('① 始める前の確かめ', [args.to ? `行き先のタグ ${args.to} がありません` : '行き先のタグが見つかりません (git fetch --tags の後も v のタグが無い)']);
report.to = to;

const exactTag = git('describe', '--tags', '--match', 'v*', '--exact-match', 'HEAD').stdout.trim();
let from: string | null = args.from;
if (from && (!tags.includes(from) || git('merge-base', '--is-ancestor', from, to).status !== 0)) {
  stop('① 始める前の確かめ', [`--from ${from} は使えません (そのタグが無いか、${to} より前の版ではありません)`]);
}
if (!from) {
  const base = exactTag || git('describe', '--tags', '--match', 'v*', '--abbrev=0', 'HEAD').stdout.trim();
  from = base && base !== to ? base : null;
}
report.from = from;

// ★ もう行き先の版で、前の回が最後まで済んでいれば何もしない (印は ⑦ の後にだけ書き、③ の頭で消す)
const DONE = path.join(ROOT, '.upgrade-done');
const doneTag = fs.existsSync(DONE) ? fs.readFileSync(DONE, 'utf8').trim() : null;
if (alreadyDone({ exactTag, to, doneTag, resumed: args.resumed, again: args.again })) {
  report = { ...report, ok: true, stage: null, already: true };
  finish(0);
}

const dockerNames = (() => {
  const r = run('docker', ['ps', '--format', '{{.Names}}'], { capture: true });
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : null;
})();
if (serverRunsInDocker(dockerNames, exists('server/node_modules'))) {
  stop('① 始める前の確かめ', [
    '本体を Docker で動かしているので、このコマンドは何もしません',
    `Docker の手順: ${GUIDE}「基本の更新手順」の docker-compose.full.yml の 2 行。手元の node で動かしているなら、基本の手順 2 から`,
  ]);
}

if (git('merge-base', '--is-ancestor', 'HEAD', to).status !== 0) {
  stop('① 始める前の確かめ', [
    `今の位置 (${git('describe', '--tags', 'HEAD').stdout.trim() || 'HEAD'}) は ${to} より前ではありません (後ろへ戻る・main を追っていてタグより先にいる・手元のコミットがある、のどれか)`,
    `main を追っているなら: git pull と ${GUIDE} の「基本の更新手順」2〜5 で上げてください`,
  ]);
}

if (!exists('server/.env')) stop('① 始める前の確かめ', ['server/.env がありません。初めて入れるときは README のセットアップから']);

// ★ 名前の付け替えは分けて数え (--no-renames)、日本語の名前は引用符で包まない (core.quotepath=false)
const dirty = git('-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', 'HEAD').stdout.split(/\r?\n/).filter(Boolean);
const changed = git('-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', 'HEAD', to).stdout.split(/\r?\n/).filter(Boolean);
const d = judgeDirty(dirty, changed);
if (d.blocking.length) {
  stop('① 始める前の確かめ', [
    `手元で直したファイルが、${to} で変わるファイルと重なっています: ${d.blocking.join(', ')}`,
    `次に: 直した中身を別に控えてから戻してください (${nextCommand([`git stash`], P)})。くわしく: ${GUIDE}「まとめて更新する」`,
  ]);
}
if (d.others.length) report.notes.push(`手元で直したファイル (切り替えでは変わらないのでそのまま): ${d.others.join(', ')}`);

if (!args.resumed) {
  console.log(from
    ? `[upgrade] 先に読んでください: ${from} → ${to} のあいだの「バージョン別の更新ノート」(${GUIDE})`
    : `[upgrade] 先に読んでください: 前の版から ${to} までの「バージョン別の更新ノート」(${GUIDE})。前の版は --from で教えられます`);
}

// ---------------------------------------------------------------- ②

const headCommit = git('rev-parse', 'HEAD').stdout.trim();
const toCommit = git('rev-parse', `${to}^{commit}`).stdout.trim();
if (headCommit !== toCommit) {
  report.stage = '② 行き先へ切り替え';
  if (d.locks.length) {
    if (git('checkout', '--', ...d.locks).status !== 0) stop('② 行き先へ切り替え', [`package-lock.json を今の版の形に戻せませんでした: ${d.locks.join(', ')}`]);
    report.notes.push(`npm が書き換えた package-lock.json を今の版の形に戻してから切り替えました: ${d.locks.join(', ')}`);
  }
  if (run('git', ['checkout', '--quiet', to]).status !== 0) stop('② 行き先へ切り替え', [`${to} へ切り替えられませんでした (上の git の文を見てください)`]);
  report.changed = true;
  // ★ 行き先の版のこのコマンドで ③ から続ける (新しい版で段や確かめが増えても飛ばさない)
  if (exists('scripts/upgrade.mts')) {
    const pass = ['--resumed', '--to', to, ...(from ? ['--from', from] : []), ...(args.skipBackup ? ['--skip-backup'] : []), ...(args.noBuild ? ['--no-build'] : [])];
    const r = run(process.execPath, [path.join(ROOT, 'scripts/upgrade.mts'), ...pass]);
    process.exit(r.status);
  }
}
// ★ 切り替えた後の思わぬ失敗でも、結果の文とファイルを出して終わる (中身は画面にだけ)
process.on('uncaughtException', (e) => {
  console.error(e);
  stop(report.stage || '③ 部品の取り込み', ['思わぬ失敗で止まりました (上の文を見てください)', '次に: 直してから npm run upgrade をもう一度']);
});

// ---------------------------------------------------------------- ③

report.stage = '③ 部品の取り込み';
report.changed = true; // ここから先は作業場所 (node_modules・DB・画面) を変える
fs.rmSync(DONE, { force: true }); // 途中で止まった回を「済んだ」と読まない
const parts: { dir: string; extra: string[] }[] = [
  { dir: 'server', extra: [] },
  { dir: 'dashboard', extra: [] },
  { dir: 'client', extra: ['--ignore-scripts'] }, // 画面は ⑥ で作る
];
for (const opt of ['agent-server', 'rtc-server']) {
  if (exists(`${opt}/node_modules`)) parts.push({ dir: opt, extra: [] });
  else report.skipped.push(opt);
}
for (const p of parts) {
  if (!exists(`${p.dir}/package.json`)) continue;
  console.log(`[upgrade] ③ ${p.dir} の npm install`);
  if (npm(path.join(ROOT, p.dir), ['install', ...p.extra]).status !== 0) {
    stop('③ 部品の取り込み', [
      `${p.dir} の npm install に失敗しました (上の npm の文を見てください)`,
      P === 'win32' ? '次に: EBUSY・EPERM なら、本体・rtc-server を止めてから npm run upgrade をもう一度' : '次に: 直してから npm run upgrade をもう一度 (頭から流し直して続きます)',
      ...(P === 'win32' ? [] : ['★ 上に EACCES (root-owned files) と出ていたら、npm の置き場 (~/.npm) に管理者の持ち物が混じっています (前に sudo npm を使った名残り)。npm が案内する sudo chown を打つか、管理者の権限が無ければ置き場を替えて流し直す (その回だけ: npm_config_cache=~/.npm-tealus npm run upgrade / ずっと: npm config set cache ~/.npm-tealus、戻すのは npm config delete cache)']),
    ]);
  }
}

// ---------------------------------------------------------------- ④

report.stage = '④ DB の写し';
const fileEnv = parseEnv(fs.readFileSync(path.join(ROOT, 'server/.env'), 'utf8')) as Record<string, string>;
const env = { ...fileEnv, ...process.env } as Record<string, string | undefined>; // ★ migrate (dotenv) と同じ: シェルの環境変数が勝つ
const st = parseMigrateStatus(run(process.execPath, ['src/db/migrate.mts', '--status'], { cwd: path.join(ROOT, 'server'), capture: true }).stdout);

if (st.state === 'needs-baseline') {
  stop('④ DB の写し', [
    'DB に migration の台帳がありません。どこまで当ててあるかを決める必要があります (DB はまだ変えていません)',
    `次に: ${nextCommand(['cd server', 'npm run migrate'], P)} で出る案内に従ってから、npm run upgrade をもう一度`,
    `くわしく: ${GUIDE}「3. ★ DB を更新」`,
  ]);
}
if (st.state === 'unreachable') {
  stop('④ DB の写し', [
    'DB に届きません (DB はまだ変えていません)。DB が動いているか、server/.env の DB_HOST・DB_PORT・口座・パスワードを確かめてください',
    '本体を Docker で動かしていて箱を止めているなら、このコマンドではなく Docker の手順で',
  ]);
}

if (st.state === 'up-to-date') {
  console.log('[upgrade] ④ 未適用の migration は無いので、写しは取りません');
} else if (args.skipBackup) {
  report.notes.push('--skip-backup で流しました (DB の写しはこのコマンドでは取っていません)');
} else {
  const n = new Date();
  const stamp = [n.getFullYear(), n.getMonth() + 1, n.getDate(), n.getHours(), n.getMinutes()].map((x, i) => String(x).padStart(i ? 2 : 4, '0')).join(''); // 手元の時刻
  const rel = `backups/upgrade-${from || to}-${stamp}.dump`;
  fs.mkdirSync(path.join(ROOT, 'backups'), { recursive: true });
  const owner = env.DB_OWNER_USER;
  const db = { host: env.DB_HOST || 'localhost', port: env.DB_PORT || '5432', name: env.DB_NAME || 'tealus', user: owner || env.DB_USER || 'tealus', password: owner ? env.DB_OWNER_PASSWORD : env.DB_PASSWORD };
  const containers: ContainerInfo[] | null = (() => {
    const r = run('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Ports}}'], { capture: true });
    if (r.status !== 0) return null;
    return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [name, image, ports] = l.split('\t'); return { name, image: image || '', ports: ports || '' }; });
  })();
  const hasLocalPgDump = run('pg_dump', ['--version'], { capture: true }).status === 0;
  const method = pickBackupMethod({ dbHost: db.host, dbPort: db.port, containers, hasLocalPgDump });
  console.log(`[upgrade] ④ 未適用の migration が ${st.state === 'pending' ? `${st.count} 件ある` : 'あるかもしれない'}ので、DB の写しを ${rel} に取ります`);
  let ok = false;
  if (method.kind === 'container') {
    // 箱の中の pg_dump (版が必ず合う)。箱の中の口から取るので、パスワードは渡さない
    const tmp = '/tmp/tealus-upgrade.dump';
    ok = run('docker', ['exec', method.container, 'pg_dump', '-U', db.user, '-Fc', '-f', tmp, db.name]).status === 0
      && run('docker', ['cp', `${method.container}:${tmp}`, path.join(ROOT, rel)]).status === 0;
    run('docker', ['exec', method.container, 'rm', '-f', tmp], { capture: true });
  } else if (method.kind === 'local') {
    // ★ パスワードは引数に置かず環境変数で。-f で直にファイルへ (#566)
    ok = run('pg_dump', ['-h', db.host, '-p', db.port, '-U', db.user, '-Fc', '-f', path.join(ROOT, rel), db.name], { env: { ...process.env, PGPASSWORD: db.password || '' } }).status === 0;
  }
  ok = ok && fs.existsSync(path.join(ROOT, rel)) && fs.statSync(path.join(ROOT, rel)).size > 0;
  if (!ok) {
    fs.rmSync(path.join(ROOT, rel), { force: true }); // ★ 半端な写しを本物と同じ名前で残さない
    // 取り方の例は画面にだけ (ホスト・口・DB の名前を貼る文に入れない)
    console.log(`[upgrade] 取り方の例 (パスワードは聞かれたら入れる): pg_dump -h ${db.host} -p ${db.port} -U <口座> -Fc -f backups/manual.dump ${db.name}`);
    stop('④ DB の写し', [
      method.kind === 'none' ? 'pg_dump が見つかりません (手元にも、DB の口を出している Postgres の箱にも)' : 'DB の写しを取れませんでした (上の pg_dump の文を見てください)',
      `次に: 写しを取ってから npm run upgrade -- --skip-backup${from ? ` --from ${from}` : ''} を流してください (取り方の例は上に出しました)`,
      `くわしく: ${GUIDE}「0. 事前準備」`,
    ]);
  }
  report.notes.push(`DB の写し: ${rel}`);
}

// ---------------------------------------------------------------- ⑤

report.stage = '⑤ DB の更新';
console.log('[upgrade] ⑤ npm run migrate');
if (npm(path.join(ROOT, 'server'), ['run', 'migrate']).status !== 0) {
  stop('⑤ DB の更新', ['migrate に失敗しました (上の migrate の文を見てください)', `次に: 直してから npm run upgrade をもう一度 (頭から流し直して続きます${from ? `。--from ${from} を付けると見比べが出ます` : ''})`, `くわしく: ${GUIDE}「3. ★ DB を更新」`]);
}

// ---------------------------------------------------------------- ⑥

if (args.noBuild) {
  report.notes.push(`--no-build: 画面はまだ作っていません。再起動の後に ${nextCommand(['cd client', 'npm run build'], P)}`);
} else {
  report.stage = '⑥ 画面の作り直し';
  console.log('[upgrade] ⑥ client の npm run build');
  if (npm(path.join(ROOT, 'client'), ['run', 'build']).status !== 0) {
    stop('⑥ 画面の作り直し', ['client の build に失敗しました (上の文を見てください)', `次に: 直してから ${nextCommand(['cd client', 'npm run build'], P)}`]);
  }
}

// ---------------------------------------------------------------- ⑦

const readOr = (rel: string): string => (exists(rel) ? fs.readFileSync(path.join(ROOT, rel), 'utf8') : '');
const atFrom = (rel: string): string | null => {
  if (!from) return null;
  const r = git('show', `${from}:${rel}`);
  return r.status === 0 ? r.stdout : '';
};
const compares: { example: string; env: string }[] = [
  { example: 'server/.env.example', env: 'server/.env' },
  { example: 'client/.env.example', env: 'client/.env' },
];
if (!report.skipped.includes('agent-server')) compares.push({ example: 'agent-server/.env.example', env: 'agent-server/.env' });
if (!report.skipped.includes('rtc-server')) compares.push({ example: 'rtc-server/.env.example', env: 'server/.env' }); // rtc-server は server/.env を読む
for (const c of compares) {
  if (!exists(c.example)) continue;
  const names = addedEnvNames(atFrom(c.example), readOr(c.example), readOr(c.env));
  if (names && names.length) report.notes.push(`${c.env} に無い名前 (${from} → ${to} で ${c.example} に増えた): ${names.join(', ')}`);
}

report = { ...report, ok: true, stage: null, lines: [], detached: git('symbolic-ref', '-q', 'HEAD').status !== 0 };
try { fs.writeFileSync(DONE, to + String.fromCharCode(10)); } catch { /* 印が無ければ次も頭から流すだけ */ }
finish(0);
