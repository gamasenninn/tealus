/**
 * async の口が失敗しても、応答を返す (リファクタリングループ 41、12-01)
 *
 * ★ Express 4 は async の口の失敗 (拒否された Promise) を拾わない。try の外の await が失敗すると
 *   応答が返らず、画面は時間切れまで待った (ループ 40 のグループ作成、スタンプの生成・音声・写真のアップロードなど)。
 *   口ごとに try を足すのでなく、Layer で next(err) へ渡し、最後の errorHandler (#603) が返す
 * ★ 受け取ったファイルを消すのは discardUploadOnFailure (下の 2 件)。保存し終えた後の失敗では消さない
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { installAsyncErrorCatch } from '../../src/middleware/asyncErrors.mts';
import { errorHandler } from '../../src/middleware/errorHandler.mts';
import { discardUploadOnFailure } from '../../src/middleware/upload.mts';

installAsyncErrorCatch();
installAsyncErrorCatch();   // 2 回呼んでも 1 回だけ差し替える (下のテストが 1 回ずつ next を受けることで見る)

function makeApp(setup: (app: express.Express) => void) {
  const app = express();
  app.use(express.json());
  setup(app);
  app.use(errorHandler);
  return app;
}

describe('async の口の失敗', () => {
  it('★ await が失敗したら 500 を返す (以前は応答が無かった)', async () => {
    const app = makeApp((a) => a.get('/api/x', async () => { await Promise.reject(new Error('DB が落ちた')); }));
    const res = await request(app).get('/api/x').timeout(2000);
    expect(res.status).toBe(500);
    expect(res.body.error).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain('DB が落ちた');   // 中身は外に出さない (errorHandler の決まった文)
  });

  it('★ router の中・口の前の中継 (async) も拾う', async () => {
    const r = express.Router({ mergeParams: true });
    r.post('/', async (_q, _s, next) => { await Promise.resolve(); next(); }, async () => { throw new Error('中'); });
    const app = makeApp((a) => a.use('/api/rooms/:id/z', r));
    expect((await request(app).post('/api/rooms/1/z').timeout(2000)).status).toBe(500);
  });

  it('★ async の受け口 (err, req, res, next) の失敗も次の受け口へ渡す', async () => {
    const app = express();
    app.get('/api/e', () => { throw new Error('最初'); });
    app.use(async (_e: unknown, _q: express.Request, _s: express.Response, _n: express.NextFunction) => { await Promise.reject(new Error('受け口でも失敗')); });
    app.use(errorHandler);
    expect((await request(app).get('/api/e').timeout(2000)).status).toBe(500);
  });

  it('同期の throw・壊れた JSON の本文は、今までどおり errorHandler の番号で返る', async () => {
    const app = makeApp((a) => {
      a.get('/api/y', () => { throw new Error('同期'); });
      a.post('/api/j', (_q, s) => { s.json({ ok: true }); });
    });
    expect((await request(app).get('/api/y')).status).toBe(500);
    expect((await request(app).post('/api/j').set('Content-Type', 'application/json').send('{"a":')).status).toBe(400);
  });

  it('値を返して終わる async の口・next() を呼ぶ async の口は、今までどおり', async () => {
    const app = makeApp((a) => {
      a.get('/api/ok', async (_q, s) => { s.json({ ok: true }); return 'x'; });
      a.get('/api/n', async (_q, _s, next) => { next(); }, (_q, s) => { s.json({ second: true }); });
    });
    expect((await request(app).get('/api/ok')).body).toEqual({ ok: true });
    expect((await request(app).get('/api/n')).body).toEqual({ second: true });
  });
});

describe('受け取ったファイルを消す (discardUploadOnFailure)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-errors-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const withFile = (f: string): express.RequestHandler => (req, _s, next) => {
    (req as unknown as { file: { path: string } }).file = { path: f };
    next();
  };

  it('★ try の外の失敗 (500) でも消す', async () => {
    const f = path.join(dir, 'a.webm');
    fs.writeFileSync(f, 'x');
    const app = makeApp((a) => a.post('/api/up', withFile(f), discardUploadOnFailure, async () => { throw new Error('確かめで失敗'); }));
    expect((await request(app).post('/api/up').timeout(2000)).status).toBe(500);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(f)).toBe(false);
  });

  it('★ 保存し終えた (uploadSaved) 後の失敗では消さない (投稿が指しているファイル)', async () => {
    const f = path.join(dir, 'b.webm');
    fs.writeFileSync(f, 'y');
    const app = makeApp((a) => a.post('/api/up', withFile(f), discardUploadOnFailure, async (_q, s) => {
      s.locals.uploadSaved = true;
      throw new Error('保存のあとで失敗');
    }));
    expect((await request(app).post('/api/up').timeout(2000)).status).toBe(500);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(f)).toBe(true);
  });
});
