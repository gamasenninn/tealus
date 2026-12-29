/**
 * #442 doctor 第 2 版 — 実測する口。
 *
 * ★ 第 1 版 (#438) は **設定を見るだけ**だった。この版で足すのは「実際に引いて確かめる」側:
 *
 *   1 DB migration の適用状態   … ★ `planMigrations` を作り直さずに使う
 *   2 本線 (cc-main) の生死      … ★ #701 で外した (送り手が 2026-12-25 から居ない)
 *   3 辞書オーバーレイの掛け違い  … ★ DB を直したのに在庫の語彙が古いまま、を黙らせない (#384)
 *   4 外部疎通                   … ★ 別の口 (--probe)。既定では叩かない
 *
 * ★★ 守る約束は第 1 版から継ぐ (止めない / 何を設定すればよいかを出す / 実測した範囲しか言わない /
 *   値を出さない)。★★★ この版で足す約束が 1 つ:
 *
 *   ★ **「叩けなかった」と「叩かなかった」を区別する。** 「疎通 0 件」が
 *     「確かめて全部だめ」なのか「そもそも叩いていない」なのか読めないと、沈黙と同じになる。
 */
import {
  judgeMigrations,
  judgeOverlayDrift,
  judgeProbe,
  runDeepChecks,
  type Finding,
  type ProbeResult,
} from '../../src/lib/doctor.mts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const text = (f: Finding): string => `${f.detail}\n${f.fix}`;

describe('#442 (1) DB migration の適用状態', () => {
  it('未適用があれば warn。★ ファイル名を出す', () => {
    const f = judgeMigrations(['028_x.sql', '029_y.sql'], 27);
    expect(f.level).toBe('warn');
    expect(f.detail).toContain('028_x.sql');
    expect(f.detail).toContain('029_y.sql');
    // ★ 約束 2: 何をすればよいか
    expect(f.fix).toContain('npm run migrate');
  });

  it('未適用ゼロなら info。★ ただし「全部 OK」とは言わず、適用済みの件数を出す', () => {
    const f = judgeMigrations([], 27);
    expect(f.level).toBe('info');
    expect(f.detail).toContain('27');
    expect(f.detail).not.toContain('全部 OK');
  });

  it('★ 引けなかったときは「0 件」と言わない (沈黙と区別する)', () => {
    const f = judgeMigrations(null, null);
    expect(f.level).toBe('warn');
    expect(f.detail).toContain('引けませんでした');
    // ★ 「0 件」を**明示的に否定する**こと。★★ 単に書かないだけだと、読み手が 0 と埋めてしまう
    expect(f.detail).toContain('「未適用 0 件」ではありません');
  });
});

describe('#442 (2) 本線 (cc-main) の生死 → #701 で外した', () => {
  // ★ 送り手 (repo の外の本線) が 2026-12-25 から居なくなり、毎回 warn を出すだけの項目になった。
  //   「送り手が居ないなら出さない」にすると、送り手の死 (この項目の目的) と見分けが付かないので、項目ごと外した
  it('手動の口 (runDeepChecks) に cc-main-heartbeat が出ない', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-ws-'));
    const ids = runDeepChecks({ AGENT_WORKSPACE_ROOT: root }).map((f) => f.id);
    expect(ids).not.toContain('cc-main-heartbeat');
    expect(ids).toContain('workspace-secrets');
  });
});

describe('#442 (3) 辞書オーバーレイの掛け違い (#384)', () => {
  it('★ DB と在庫の語彙がずれていたら warn。★★ 「どちらが新しいか」まで書く', () => {
    const f = judgeOverlayDrift({ dbTerms: 257, overlayTerms: 259, dbAliases: 700, overlayAliases: 700 });
    expect(f.level).toBe('warn');
    expect(f.detail).toContain('257');
    expect(f.detail).toContain('259');
    // ★ 2026-09-15 に手で埋めた手順がそのまま出ること
    expect(f.fix).toContain('reload-vocab');
  });

  it('一致していれば info', () => {
    const f = judgeOverlayDrift({ dbTerms: 299, overlayTerms: 299, dbAliases: 700, overlayAliases: 700 });
    expect(f.level).toBe('info');
  });

  it('★ どちらかが引けなければ warn。★★ 「ずれ 0」と言わない', () => {
    const base = { dbAliases: 700, overlayAliases: 700 };
    expect(judgeOverlayDrift({ ...base, dbTerms: null, overlayTerms: 299 }).level).toBe('warn');
    expect(judgeOverlayDrift({ ...base, dbTerms: 299, overlayTerms: null }).level).toBe('warn');
    expect(judgeOverlayDrift({ ...base, dbTerms: null, overlayTerms: null }).detail).not.toContain('一致');
  });

  // ★ 2026-09-18 実地: 語は 303 = 303 のまま、別名だけを 1 行 動かした。
  //   ★★ 語しか見ていなかった当時の口は「ずれ 0」と答える = 掛け違いを 1 件も検知できない。
  it('★★★ 語の件数が一致していても、別名がずれていたら warn', () => {
    const f = judgeOverlayDrift({ dbTerms: 303, overlayTerms: 303, dbAliases: 758, overlayAliases: 757 });
    expect(f.level).toBe('warn');
    expect(f.detail).toContain('758');
    expect(f.detail).toContain('757');
    expect(f.detail).toContain('別名');
    expect(f.fix).toContain('reload-vocab');
  });

  it('★ 語も別名も一致して初めて info', () => {
    expect(judgeOverlayDrift({ dbTerms: 303, overlayTerms: 303, dbAliases: 758, overlayAliases: 758 }).level).toBe('info');
  });

  it('★★ 別名を引けなければ warn。★★★ 語が一致していても「ずれ 0」と言わない', () => {
    const f = judgeOverlayDrift({ dbTerms: 303, overlayTerms: 303, dbAliases: null, overlayAliases: 758 });
    expect(f.level).toBe('warn');
    expect(f.detail).not.toContain('ずれ 0');
  });

  // ★ 渡し忘れを 0 件と読まない (★★ 省略できる引数は「妥当に見える嘘」を返す)
  it('★★★★ 別名の件数を渡し忘れたら warn。★ 0 件と読まない', () => {
    const f = judgeOverlayDrift({ dbTerms: 303, overlayTerms: 303 } as never);
    expect(f.level).toBe('warn');
    expect(f.detail).not.toContain('0 件');
  });
});

describe('#442 (4) 外部疎通 — ★ 3 値で出る', () => {
  const R = (over: Partial<ProbeResult>): ProbeResult =>
    ({ route: 'Light', model: 'gpt-5.5', via: 'codex(subscription)', status: 'not-probed', note: '' , ...over });

  it('★ 成功 / 失敗 / 叩かなかった が 3 つとも読める', () => {
    const f = judgeProbe([
      R({ route: 'Router', model: 'gpt-4o-mini', via: 'OpenAI API', status: 'ok', note: '鍵で一覧に在り' }),
      R({ route: 'Deep', model: 'gpt-9-nope', via: 'OpenAI API', status: 'failed', note: '鍵の一覧に無い' }),
      R({ route: 'Light', status: 'not-probed', note: 'codex subscription 経由なので API 鍵では確かめられない' }),
    ]);
    expect(f.detail).toContain('ok');
    expect(f.detail).toContain('failed');
    expect(f.detail).toContain('not-probed');
    // ★ どの鍵でどの経路を叩いたかを並記する (#442 の「何を比べてよいか まで書く」)
    expect(f.detail).toContain('OpenAI API');
    expect(f.detail).toContain('codex(subscription)');
  });

  it('★★ 表に無いモデルでも、叩けば failed として出る (第 1 版の表照合では捕まえられない側)', () => {
    const f = judgeProbe([R({ route: 'Deep', model: 'gpt-9-nope', via: 'OpenAI API', status: 'failed', note: '鍵の一覧に無い' })]);
    expect(f.level).toBe('warn');
    expect(f.detail).toContain('gpt-9-nope');
  });

  it('★★★ 1 件も叩かなかったときに「全部だめ」と読めない', () => {
    const f = judgeProbe([R({ status: 'not-probed' })]);
    expect(f.level).toBe('info');
    expect(text(f)).toContain('叩いていません');
  });

  it('★ 失敗が無くても「全部 OK」と言わない', () => {
    const f = judgeProbe([R({ route: 'Router', via: 'OpenAI API', status: 'ok' })]);
    expect(text(f)).not.toContain('全部 OK');
  });
});
