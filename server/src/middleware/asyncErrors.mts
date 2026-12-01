/**
 * async の口の失敗を受け止める (リファクタリングループ 41、12-01)
 *
 * ★ Express 4 は async の口の失敗 (拒否された Promise) を拾わない。try の外の await が失敗すると
 *   応答が返らず、画面は時間切れまで待った。サーバには unhandledRejection の 1 行だけが残った
 *   (ループ 40 のグループ作成、スタンプの生成・音声・写真のアップロードの前の確かめ、pool.connect など)。
 *   口ごとに try を足すのでなく、ここで 1 か所で next(err) へ渡す (Express 5 が標準でやっていること)
 * ★ Express の内側 (Layer) を差し替える。Express 5 に上げたらこの差し替えは要らない (installAsyncErrorCatch は何もしない)
 * ★ 拾った失敗は、app の最後の errorHandler (#603) が決まった文の JSON で返す。受け取ったファイルは各口の discardUploadOnFailure が消す
 * ★ 拾わないもの: router.param / app.param の関数 (Layer を通らない)、multer に渡す続きの関数 (media.mts の async (err) => ...)。
 *   そこに async を書くときは自分で try を持つこと
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

type Handler = (...a: unknown[]) => unknown;
interface LayerProto {
  handle_request: (req: unknown, res: unknown, next: (err?: unknown) => void) => void;
  handle_error: (err: unknown, req: unknown, res: unknown, next: (err?: unknown) => void) => void;
  handle: Handler;
  __asyncErrorCatch?: boolean;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> => !!v && typeof (v as { then?: unknown }).then === 'function';

/** Express 4 の Layer を、async の失敗も next(err) へ渡す形にする。何度呼んでも 1 回だけ */
export function installAsyncErrorCatch(): void {
  const major = Number(String(require('express/package.json').version).split('.')[0]);
  if (major >= 5) return;   // Express 5 は自分で拾う
  const Layer = require('express/lib/router/layer.js') as { prototype: LayerProto };
  const proto = Layer.prototype;
  if (proto.__asyncErrorCatch) return;
  proto.__asyncErrorCatch = true;

  // 元の handle_request / handle_error と同じ形 (引数の数で振り分ける・同期の throw は next(err)) に、Promise の拒否を足す
  proto.handle_request = function (req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next();
    try {
      const r = fn(req, res, next);
      if (isThenable(r)) Promise.resolve(r).catch((err: unknown) => next(err ?? new Error('async の口が空の理由で失敗しました')));
    } catch (err) {
      next(err);
    }
  };
  proto.handle_error = function (error, req, res, next) {
    const fn = this.handle;
    if (fn.length !== 4) return next(error);
    try {
      const r = fn(error, req, res, next);
      if (isThenable(r)) Promise.resolve(r).catch((err: unknown) => next(err ?? error));
    } catch (err) {
      next(err);
    }
  };
}
