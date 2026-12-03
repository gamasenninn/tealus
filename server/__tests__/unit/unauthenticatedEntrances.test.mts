/**
 * 認証を通らない口の一覧を固定する (2026-12-03 見直し A-1、docs/17 §3.3)
 *
 * ★ RLS のもとでは、認証を通らない口は「誰でもない」で DB を引く。鍵のある表に当たると 0 行・書き込み拒否になり、黙って効かない
 *   (12-02〜12-03: LINE の投稿と /media の #601 の判定)。口を足すときは、その口で誰として DB を引くかを決めてから、ここに足すこと
 * ★ 管理画面の口 (routes/admin/) は admin/index.mts でまとめて認証する。各ファイルは数えない
 */
import fs from 'node:fs';
import path from 'node:path';

const ROUTES = path.join(import.meta.dirname, '../../src/routes');
const AUTH = /\b(authenticate|requireBot|botAuth)\b/;

/** 認証の無い口と、DB をどう引くか */
const KNOWN: Record<string, string> = {
  'clientErrors.mts': '画面のエラーを記録に書くだけ (DB を引かない)',
  'config.mts': '画面の設定を返すだけ (DB を引かない)',
  'line.mts': 'LINE の署名を確かめてから、LINE Bridge の口座で流す (dispatchEvent の runAsUser)',
  'version.mts': '版を返すだけ (DB を引かない)',
};

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      // まとめて認証している包み (index.mts が認証する) は中を数えない
      const index = path.join(full, 'index.mts');
      if (fs.existsSync(index) && AUTH.test(fs.readFileSync(index, 'utf8'))) continue;
      out.push(...routeFiles(full));
    } else if (e.name.endsWith('.mts')) {
      out.push(path.relative(ROUTES, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

describe('認証を通らない口の一覧 (docs/17 §3.3)', () => {
  it('★ 認証の無い routes のファイルは、決めてある 4 つだけ (増えたら、誰として DB を引くかを決めてから KNOWN に足す)', () => {
    const noAuth = routeFiles(ROUTES).filter((f) => !AUTH.test(fs.readFileSync(path.join(ROUTES, f), 'utf8'))).sort();
    expect(noAuth).toEqual(Object.keys(KNOWN).sort());
  });

  it('★ LINE の口は LINE Bridge の口座で流す (12-03 の直しが外れていない)', () => {
    expect(fs.readFileSync(path.join(ROUTES, 'line.mts'), 'utf8')).toMatch(/runAsUser\(botUserId/);
  });

  it('★ /media の判定は人のいない仕事の口座で流す (12-03 の直しが外れていない)', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../../src/services/deletedMedia.mts'), 'utf8');
    expect(src).toMatch(/return runAsSystem\(\(\) => isMediaHiddenInner/);
  });
});
