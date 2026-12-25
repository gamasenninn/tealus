/**
 * npm run upgrade の判断 (docs/upgrade-guide.md「まとめて更新する」)。★ 文字だけを見る (git・npm・pg・Docker に触らない)
 */
import {
  parseUpgradeArgs, pickLatestTag, compareVersions, judgeDirty, liveEnvNames, addedEnvNames,
  parseMigrateStatus, serverRunsInDocker, pickBackupMethod, isLocalHost, nextCommand, formatReport, alreadyDone,
} from '../upgradePlan.ts';

describe('parseUpgradeArgs', () => {
  it('既定は全部 false・行き先も前の版も無し', () => {
    expect(parseUpgradeArgs([])).toEqual({ to: null, from: null, skipBackup: false, noBuild: false, resumed: false, again: false, unknown: [] });
  });
  it('--to / --from / --skip-backup / --no-build / --resumed', () => {
    expect(parseUpgradeArgs(['--to', 'v0.16.0', '--from', 'v0.15.0', '--skip-backup', '--no-build', '--resumed']))
      .toEqual({ to: 'v0.16.0', from: 'v0.15.0', skipBackup: true, noBuild: true, resumed: true, again: false, unknown: [] });
  });
  it('知らない引数は unknown に (黙って無視しない)', () => {
    expect(parseUpgradeArgs(['--skipbackup']).unknown).toEqual(['--skipbackup']);
  });
  it('--to の後に値が無ければ unknown', () => {
    expect(parseUpgradeArgs(['--to']).unknown).toEqual(['--to']);
  });
});

describe('pickLatestTag / compareVersions', () => {
  it('★ 版の数で比べる (文字順だと v0.9.0 が最後に来る)', () => {
    expect(pickLatestTag(['v0.10.0', 'v0.16.0', 'v0.9.0', 'v0.15.1'])).toBe('v0.16.0');
  });
  it('vX.Y.Z の形でないタグ (試しのタグ・rc) は選ばない', () => {
    expect(pickLatestTag(['v0.16.0', 'v0.17.0-rc1', 'test', 'v1'])).toBe('v0.16.0');
  });
  it('タグが無ければ null', () => {
    expect(pickLatestTag([])).toBeNull();
  });
  it('compareVersions', () => {
    expect(compareVersions('v0.10.0', 'v0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('v0.16.0', 'v0.16.0')).toBe(0);
    expect(compareVersions('v0.15.1', 'v0.16.0')).toBeLessThan(0);
  });
});

describe('judgeDirty (手元で直したファイル)', () => {
  it('切り替えで変わるファイルと重なれば止める', () => {
    expect(judgeDirty(['server/src/app.mts', 'docker-compose.full.yml'], ['server/src/app.mts']))
      .toEqual({ blocking: ['server/src/app.mts'], locks: [], others: ['docker-compose.full.yml'] });
  });
  it('★ package-lock.json は止めない (npm install が書き換える)。重なるものは locks に', () => {
    expect(judgeDirty(['client/package-lock.json', 'server/package-lock.json'], ['client/package-lock.json']))
      .toEqual({ blocking: [], locks: ['client/package-lock.json'], others: [] });
  });
  it('直したファイルが無ければ全部空', () => {
    expect(judgeDirty([], ['a'])).toEqual({ blocking: [], locks: [], others: [] });
  });
});

describe('liveEnvNames / addedEnvNames (値は読まない)', () => {
  const example = ['# 説明', 'DB_HOST=localhost', '# OLD_NAME=1', '  PORT = 3000', 'lower=1', 'EMPTY='].join('\n');
  it('コメントでない行の名前だけ', () => {
    expect(liveEnvNames(example)).toEqual(['DB_HOST', 'PORT', 'EMPTY']);
  });
  it('前の版の見本に無く今の見本にある名前のうち、.env に無いもの', () => {
    const before = 'DB_HOST=x\n';
    const env = 'DB_HOST=secret-value\nEMPTY=\n';
    expect(addedEnvNames(before, example, env)).toEqual(['PORT']);
  });
  it('前の版が分からなければ null (見比べない)', () => {
    expect(addedEnvNames(null, example, '')).toBeNull();
  });
  it('★ 返すのは名前だけ (.env の値を含まない)', () => {
    const out = JSON.stringify(addedEnvNames('', 'NEW_KEY=abc\n', 'OTHER=topsecret\n'));
    expect(out).not.toContain('topsecret');
    expect(out).not.toContain('abc');
  });
});

describe('parseMigrateStatus (migrate --status の 1 行)', () => {
  it('4 つの状態', () => {
    expect(parseMigrateStatus('MIGRATE_STATUS {"state":"pending","count":3}')).toEqual({ state: 'pending', count: 3 });
    expect(parseMigrateStatus('MIGRATE_STATUS {"state":"up-to-date","count":0}')).toEqual({ state: 'up-to-date', count: 0 });
    expect(parseMigrateStatus('MIGRATE_STATUS {"state":"needs-baseline","count":0}')).toEqual({ state: 'needs-baseline', count: 0 });
    expect(parseMigrateStatus('MIGRATE_STATUS {"state":"unreachable","count":0}')).toEqual({ state: 'unreachable', count: 0 });
  });
  it('ほかの行が混じっていても印の行だけ読む', () => {
    expect(parseMigrateStatus('dotenv injecting\nMIGRATE_STATUS {"state":"pending","count":1}\n')).toEqual({ state: 'pending', count: 1 });
  });
  it('印の行が無い・壊れている → unknown (写しは取る側に倒す)', () => {
    expect(parseMigrateStatus('error')).toEqual({ state: 'unknown', count: 0 });
    expect(parseMigrateStatus('MIGRATE_STATUS {bad')).toEqual({ state: 'unknown', count: 0 });
  });
});

describe('serverRunsInDocker', () => {
  it('動いている箱に tealus_server_prod がある → Docker', () => {
    expect(serverRunsInDocker(['tealus_postgres_prod', 'tealus_server_prod'], true)).toBe(true);
  });
  it('★ DB の箱だけなら Docker でない', () => {
    expect(serverRunsInDocker(['tealus_postgres'], true)).toBe(false);
  });
  it('docker が無い PC (null) で server/node_modules がある → Docker でない', () => {
    expect(serverRunsInDocker(null, true)).toBe(false);
  });
  it('server/node_modules が無い → Docker とみなす', () => {
    expect(serverRunsInDocker(null, false)).toBe(true);
  });
});

describe('pickBackupMethod', () => {
  const pg = { name: 'tealus_postgres', image: 'postgres:16', ports: '127.0.0.1:5432->5432/tcp' };
  it('★ DB が手元で、その口を出している Postgres の箱があれば箱の中の pg_dump (名前でなく口で探す)', () => {
    expect(pickBackupMethod({ dbHost: 'localhost', dbPort: '5432', containers: [pg], hasLocalPgDump: true }))
      .toEqual({ kind: 'container', container: 'tealus_postgres' });
  });
  it('口が違う箱は使わない → 手元の pg_dump', () => {
    expect(pickBackupMethod({ dbHost: '127.0.0.1', dbPort: '5433', containers: [pg], hasLocalPgDump: true })).toEqual({ kind: 'local' });
  });
  it('DB が別の機械なら箱は見ない', () => {
    expect(pickBackupMethod({ dbHost: 'db.internal', dbPort: '5432', containers: [pg], hasLocalPgDump: true })).toEqual({ kind: 'local' });
  });
  it('Postgres でない箱は使わない', () => {
    expect(pickBackupMethod({ dbHost: 'localhost', dbPort: '5432', containers: [{ name: 'x', image: 'redis', ports: '0.0.0.0:5432->6379/tcp' }], hasLocalPgDump: false }))
      .toEqual({ kind: 'none' });
  });
  it('★ 口の取り違えをしない (:15432-> は 5432 でない・:::5432-> は 5432)', () => {
    const c = (ports: string) => [{ name: 'p', image: 'postgres:16', ports }];
    expect(pickBackupMethod({ dbHost: 'localhost', dbPort: '5432', containers: c('127.0.0.1:15432->5432/tcp'), hasLocalPgDump: false })).toEqual({ kind: 'none' });
    expect(pickBackupMethod({ dbHost: 'localhost', dbPort: '5432', containers: c(':::5432->5432/tcp'), hasLocalPgDump: false })).toEqual({ kind: 'container', container: 'p' });
  });
  it('どちらも無ければ none', () => {
    expect(pickBackupMethod({ dbHost: 'localhost', dbPort: '5432', containers: null, hasLocalPgDump: false })).toEqual({ kind: 'none' });
  });
  it('isLocalHost', () => {
    expect(isLocalHost('localhost')).toBe(true);
    expect(isLocalHost('127.0.0.1')).toBe(true);
    expect(isLocalHost('::1')).toBe(true);
    expect(isLocalHost('')).toBe(true);
    expect(isLocalHost('db')).toBe(false);
  });
});

describe('nextCommand (動いている OS の書き方)', () => {
  it('Windows は && を使わず ; でつなぐ', () => {
    expect(nextCommand(['cd client', 'npm run build'], 'win32')).toBe('cd client; npm run build');
  });
  it('Mac・Linux は &&', () => {
    expect(nextCommand(['cd client', 'npm run build'], 'darwin')).toBe('cd client && npm run build');
  });
});

describe('formatReport', () => {
  it('1 行目に結果、ノートの行、ブランチから外れる行', () => {
    const r = formatReport({ ok: true, stage: null, from: 'v0.15.0', to: 'v0.16.0', changed: true, lines: [], notes: [], skipped: [] });
    expect(r[0]).toBe('更新が済みました (v0.15.0 → v0.16.0)。すぐに 本体 → agent-server → rtc-server の順に再起動してください');
    expect(r.join('\n')).toContain('v0.15.0 → v0.16.0 のあいだの');
    expect(r.join('\n')).toContain('git pull');
  });
  it('止まったら 1 行目にどこで・何か変えたか', () => {
    const r = formatReport({ ok: false, stage: '④ DB の写し', from: 'v0.15.0', to: 'v0.16.0', changed: true, lines: ['次に: x'], notes: [], skipped: [] });
    expect(r[0]).toBe('④ DB の写しで止まりました。コードは v0.16.0 に切り替わっています');
    expect(r[1]).toBe('次に: x');
  });
  it('何も変えずに止まったらそう書く', () => {
    expect(formatReport({ ok: false, stage: '① 始める前の確かめ', from: 'v0.15.0', to: 'v0.16.0', changed: false, lines: [], notes: [], skipped: [] })[0])
      .toBe('① 始める前の確かめで止まりました。まだ何も変えていません');
  });
  it('★ 起こし直しの側が ① で止まっても、切り替えた後なら「切り替わっています」とノートの行', () => {
    const r = formatReport({ ok: false, stage: '① 始める前の確かめ', from: 'v0.15.0', to: 'v0.16.0', changed: true, lines: [], notes: [], skipped: [] });
    expect(r[0]).toBe('① 始める前の確かめで止まりました。コードは v0.16.0 に切り替わっています');
    expect(r.join('\n')).toContain('バージョン別の更新ノート');
  });
  it('ブランチから外れていなければ (main がタグの所にいる) git pull の行は出さない', () => {
    const r = formatReport({ ok: true, stage: null, from: 'v0.15.0', to: 'v0.16.0', changed: true, lines: [], notes: [], skipped: [], detached: false });
    expect(r.join('\n')).not.toContain('git pull');
  });
  it('★ 何も変えずに止まったら、ノートの範囲とブランチの行は出さない', () => {
    const r = formatReport({ ok: false, stage: '① 始める前の確かめ', from: 'v0.15.0', to: 'v0.16.0', changed: false, lines: ['x'], notes: [], skipped: [] });
    expect(r).toEqual(['① 始める前の確かめで止まりました。まだ何も変えていません', 'x']);
  });
  it('前の版が分からなければ、範囲を出せない文', () => {
    const r = formatReport({ ok: true, stage: null, from: null, to: 'v0.16.0', changed: true, lines: [], notes: [], skipped: [] });
    expect(r[0]).toBe('更新が済みました (→ v0.16.0)。すぐに 本体 → agent-server → rtc-server の順に再起動してください');
    expect(r.join('\n')).toContain('前の版が分からないので');
  });
  it('飛ばした部品と、見ておいてほしいこと', () => {
    const r = formatReport({ ok: true, stage: null, from: 'v0.15.0', to: 'v0.16.0', changed: true, lines: [], notes: ['server/.env に無い名前: NEW_KEY'], skipped: ['rtc-server'] });
    expect(r.join('\n')).toContain('使っていないので飛ばしました: rtc-server');
    expect(r.join('\n')).toContain('確かめてください: server/.env に無い名前: NEW_KEY');
  });
});

describe('alreadyDone (前の回が最後まで済んだ印)', () => {
  const base = { exactTag: 'v0.99.0', to: 'v0.99.0', doneTag: 'v0.99.0', resumed: false, again: false };
  it('行き先のタグにいて、印も同じなら何もしない', () => { expect(alreadyDone(base)).toBe(true); });
  it('印が無い (途中で止まった・初めて) なら頭から', () => { expect(alreadyDone({ ...base, doneTag: null })).toBe(false); });
  it('印が前の版なら頭から', () => { expect(alreadyDone({ ...base, doneTag: 'v0.16.0' })).toBe(false); });
  it('まだ前の版にいるなら頭から', () => { expect(alreadyDone({ ...base, exactTag: 'v0.16.0' })).toBe(false); });
  it('タグの上にいない (main を追っている) なら頭から', () => { expect(alreadyDone({ ...base, exactTag: '' })).toBe(false); });
  it('--again と起こし直しの側は頭から', () => {
    expect(alreadyDone({ ...base, again: true })).toBe(false);
    expect(alreadyDone({ ...base, resumed: true })).toBe(false);
  });
  it('--again を読む', () => { expect(parseUpgradeArgs(['--again']).again).toBe(true); });
  it('済んでいたときの結果は 3 行だけ (再起動したかは知らないので「まだなら」と言う)', () => {
    const r = formatReport({ ok: true, stage: null, from: null, to: 'v0.99.0', changed: false, lines: [], notes: [], skipped: [], already: true });
    expect(r).toEqual([
      'もう v0.99.0 です (前の回で最後まで済んでいます)。何もしていません。前の回のあとにまだ再起動していなければ、本体 → agent-server → rtc-server の順に再起動してください',
      '部品と画面を作り直したいときは npm run upgrade -- --again',
      '前の回の結果 (DB の写しの場所・.env に無い名前など) は upgrade-report.txt に残っています (消していなければ)',
    ]);
  });
});
