/**
 * cc-queue HTTP ストリーム (#214)
 *
 * `@cc-{project}` の起床通知を **HTTP で受け取れる**ようにする。これまで復路は
 * `~/.tealus/cc-queue/{project}.jsonl` への file append だけで、Claude Code 側が
 * `tail -n 0 -F` で見ていた。**この復路だけが同一ホストを要求していた**ため、
 * AI セッションを別マシンで動かせなかった。
 *
 * 目的は利便性ではなく **隔離** — 本番 DB / メディア / server/.env の秘密鍵がある
 * ホストと、AI が動くホストを分ける。
 *
 * file beacon は**一切変えていない**。本 route はその横に生えた第 2 の出口で、
 * 両方を同時に有効化しないことが運用上の約束 (docs/05)。
 *
 * ★ 認可 (この module の肝):
 *   agent-server の `authenticate` は署名検証のみで DB を見ない (疎結合設計)。
 *   そこで接続時に**呼び出し元のトークンで**本体の `GET /api/rooms` を引き、
 *   参加ルームのイベントだけを配る。beacon を書く bot (agent-server) と、消費して
 *   返信する bot (CC セッション) は**別 principal で参加ルームが違う**ため、
 *   絞らないと「返信できない (bot API が 403) イベントで起こされる」うえ、
 *   読み手の権限を超えた本文が HTTP に流れる。
 *   この転送は同時に、**無効化されたユーザーのトークンの穴も塞ぐ** (本体側が 401 を返す)。
 */
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as config from '../config.mts';
import { logger } from '../lib/logger.mts';
import { getCcQueueDir, ccIntakeByServer } from '../webhook/ccQueue.mts';
import { addSubscriber, removeSubscriber, broadcastBye, type CcSubscriber } from '../webhook/ccSubscribers.mts';

export const router = express.Router();

/**
 * ★ #650 (docs/14 §5.3) CC_INTAKE=server なら受け箱を書くのは本体で、流れ (/stream) に配れるのも本体だけ。
 *   ここでつながると heartbeat は来るのに便が来ない (静かに外れる)。4000 番を直接叩く線のために 410 で断る
 *   (本体の /agent-api/cc-queue/* は本体が答えるので、ここには来ない)
 */
router.use(['/pending', '/stream'], (req: Request, res: Response, next) => {
  if (!ccIntakeByServer()) return next();
  logger.warn(`[cc-stream] 410 ${req.method} ${req.baseUrl}${req.path}: CC ブリッジの受け付けは本体に移っています (CC_INTAKE=server)`);
  res.status(410).json({ error: 'CC ブリッジの受け付けは本体に移りました。本体の /agent-api/cc-queue/* を使ってください (docs/14)' });
});

/**
 * 本体サーバが gateway-bye を呼ぶときに名乗る id (server/src/utils/gatewayBye.mts が鍵に入れる)。
 * ★ 本体のコードは import しない (パッケージをまたぐ import は CI の越境ガードで落ちる)。
 */
const GATEWAY_CALLER_ID = 'tealus-server';

/** project 名の形 (agent.mts の cc-projects と同じ)。★ #459: ファイル名になるので ../ を通さない */
const PROJECT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * 呼び出し元が `expect_back_ms` を寄越さなかった / 壊れていたときの既定 (ms)。
 *
 * ★ env にしていないのは、**値を知っているのは停止する側 (本体サーバ)** だから。
 *   こちらに設定を置くと、実際のデプロイ時間を知らない側が値を持つことになる (#361 と同じ形)。
 *   ここにあるのは「壊れた値で永久に黙り込ませない」ための床。
 */
const DEFAULT_GATEWAY_EXPECT_BACK_MS = 30000;

/**
 * ★ 中継 (本体サーバ) の計画的な再起動を、cc-queue の購読者へ予告する (#368)。
 *
 * 別マシンの CC セッションは `/agent-api/cc-queue/stream` に繋いでおり、その中継を
 * 握っているのは**本体サーバのプロセス**。本体が落ちると、この agent-server が無傷でも
 * ブリッジは切れる。しかし購読者を知っているのはこちらだけなので、**本体から一段渡して
 * こちらに配らせる**。2026-08-04 に予告なしの切断 (`curl=92`) を実測して判明した穴。
 *
 * ★ 認可は共有 JWT (mount 側の `authenticate`)。**送信元アドレスでは守れない** —
 *   本体サーバの `/agent-api` proxy が外部リクエストを `localhost` から中継するため、
 *   「loopback のみ許可」は `https://<host>/agent-api/cc-queue/gateway-bye` で破れる。
 *
 * 制御メッセージなので **room の中身は一切載せない** (`broadcastBye` が payload を固定)。
 */
router.post('/gateway-bye', (req: Request, res: Response) => {
  // ★ #459: 署名だけでは一般の利用者の鍵でも通り、全購読者の警報を最大 5 分ずつ何度でも黙らせられた。
  //   呼ぶのは本体サーバだけ (停止時に id=tealus-server の鍵を自分で作って呼ぶ)。
  const caller = (req as Request & { user?: { id?: unknown } }).user?.id;
  if (caller !== GATEWAY_CALLER_ID) {
    logger.warn(`[cc-stream] gateway-bye を拒否 (本体サーバの鍵ではない): by ${String(caller)}`);
    return res.status(403).json({ error: '本体サーバからのみ呼べます' });
  }
  const raw = (req.body as { expect_back_ms?: unknown } | undefined)?.expect_back_ms;
  const expectBackMs = (typeof raw === 'number' && Number.isFinite(raw) && raw > 0)
    ? raw
    : DEFAULT_GATEWAY_EXPECT_BACK_MS;
  const notified = broadcastBye('gateway_restart', expectBackMs);
  res.json({ notified });
});

/** 無音でも接続を維持するための heartbeat 間隔 (ms)。クライアント側でフィルタして捨てる */
function heartbeatMs(): number {
  const raw = parseInt(process.env.CC_STREAM_HEARTBEAT_MS || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 15000;
}

/**
 * 1 接続の最大寿命 (ms)。既定 55 分 (#360)。
 *
 * ★ なぜ必要か: 認可 (`allowedRooms`) は接続時に `/api/rooms` を引いた**スナップショット**で、
 *   JWT の検証も入口で 1 回だけ。接続が長生きするほど権限が古くなり、
 *   「ルームから外された / ユーザーが無効化された / トークンが失効した」のどれも
 *   開いている接続を止めない。実測で 2 時間 26 分無切断の接続が出たため顕在化した。
 *
 *   → こちらから寿命で閉じ、**クライアントの再接続ループに再ログイン + 再認可をさせる**。
 *     取りこぼしは `since` (受信済みカーソル) が防ぐので、消費側の変更は要らない。
 *
 *   ★★ 既定 55 分の由来は**誤った前提**だった (2026-08-22 に NAS 上で `nginx -T` を実測、docs/05)。
 *   ここには「nginx の `proxy_read_timeout` 3600s より短く取るため」と書いてあったが、
 *   `app.tealus.dev` の server ブロックは **60s** (connect / read / send とも)。3600s は別ブロックの値。
 *   → ★ **60s の無通信切断を抑えているのは max_age ではなく 15 秒ごとの heartbeat** (4 倍の余裕)。
 *     55 分という値自体は害が無いので変えていないが、**伸縮を検討するときは 60s と heartbeat の
 *     関係で考えること** (「3600s より短いから安全」は成り立たない)。
 *   ★★★ この訂正は 2026-08-22 に docs/05 の本文へ入ったが、**このコメントは 20 日間古いままで、
 *     2026-09-11 の調査ブリーフに 3600s を再感染させた**。本文とコメントは同時に直す。
 */
function maxAgeMs(): number {
  const raw = parseInt(process.env.CC_STREAM_MAX_AGE_MS || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 55 * 60 * 1000;
}

/**
 * 寿命切断の予告に載せる「戻ってくるまでの見込み」(ms)。
 *
 * ★ 停止 (`CC_SHUTDOWN_EXPECT_BACK_MS`) と違い、**サーバは動き続けている**。
 *   クライアントは即座に繋ぎ直せるので短くてよい。長くすると、寿命切断の直後に
 *   起きた本物の障害が、その分だけ黙って見過ごされる。
 */
const MAX_AGE_EXPECT_BACK_MS = 5000;

interface CcEvent {
  id?: string;
  room_id?: string;
  [key: string]: unknown;
}

/** project の jsonl を読んで event 配列にする。file が無ければ空配列 */
function readEvents(project: string): CcEvent[] {
  const filePath = path.join(getCcQueueDir(), `${project}.jsonl`);
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const events: CcEvent[] = [];
  for (const line of content.split('\n')) {
    if (line === '') continue;
    try { events.push(JSON.parse(line) as CcEvent); } catch { /* 壊れた行は捨てる */ }
  }
  return events;
}

/**
 * `since` (= クライアントが最後に受信した event id) 以降の backlog を返す。
 *
 * - `since` 無し → 空 (file モードの `tail -n 0` と等価。過去分は流さない)
 * - `since` が見つからない (trim で消えた / 別 project の id) → **残っている全件**。
 *   取りこぼすより多く送る方に倒す。件数はログに出す (黙って落とさない)
 */
export function backlogSince(events: CcEvent[], since: string | undefined, project: string): CcEvent[] {
  if (!since) return [];
  // ★ 最初の一致から数える (2026-12-01 ループ 39 で確かめた)。同じ id は編集で積み直されることがあり (ccIntakeUpdated)、
  //   id だけでは「1 回目まで受け取った人」と「2 回目まで」を区別できない。最後の一致にすると前者は間の便を黙って落とす。
  //   最初の一致なら後者に間の便と 2 回目を送り直すだけ (取りこぼすより多く送る方に倒す、上の方針と同じ)
  const idx = events.findIndex((e) => e.id === since);
  if (idx >= 0) return events.slice(idx + 1);
  logger.warn(`[cc-stream] since=${since} が queue に見つかりません (trim 済みの可能性)。残り ${events.length} 件を全て送ります (project=${project})`);
  return events;
}

/**
 * 呼び出し元のトークンで本体の参加ルームを引く。
 * @returns 参加 room id の Set。本体が 401 を返したら null (= こちらも 401)
 */
async function resolveAllowedRooms(req: Request): Promise<Set<string> | null> {
  const auth = req.headers.authorization as string;
  const res = await fetch(`${config.TEALUS_API_URL}/api/rooms`, {
    headers: { Authorization: auth },
  } as RequestInit);

  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`GET /api/rooms が ${res.status} を返しました`);

  const body = await res.json() as { rooms?: Array<{ id?: string }> };
  const rooms = Array.isArray(body.rooms) ? body.rooms : [];
  return new Set(rooms.map((r) => r.id).filter((id): id is string => typeof id === 'string'));
}

/** project / 認可を解決する共通前処理。解決できなければ res を送って null を返す */
async function prepare(req: Request, res: Response): Promise<{ project: string; allowedRooms: Set<string> } | null> {
  const project = typeof req.query.project === 'string' ? req.query.project : '';
  if (!project) {
    res.status(400).json({ error: 'project が必要です' });
    return null;
  }
  if (!PROJECT_NAME_RE.test(project)) {
    res.status(400).json({ error: 'project の形が不正です' });
    return null;
  }

  let allowedRooms: Set<string> | null;
  try {
    allowedRooms = await resolveAllowedRooms(req);
  } catch (err) {
    logger.error(`[cc-stream] 参加ルームの取得に失敗: ${err instanceof Error ? err.message : String(err)}`);
    res.status(502).json({ error: '本体サーバに接続できません' });
    return null;
  }
  if (!allowedRooms) {
    res.status(401).json({ error: 'トークンが無効です' });
    return null;
  }
  return { project, allowedRooms };
}

/**
 * GET /cc-queue/pending?project=X[&since=ID]
 *
 * 未受信件数を返す。**arm する前の疎通確認**がこの endpoint の主目的で、
 * 200 が返らなければクライアントは Monitor を張らずにユーザーへ提示して止まる
 * (張ってしまうと失敗が silent になる)。
 */
router.get('/pending', async (req, res) => {
  const ctx = await prepare(req, res);
  if (!ctx) return;

  const since = typeof req.query.since === 'string' ? req.query.since : undefined;
  const events = readEvents(ctx.project);
  const pending = (since ? backlogSince(events, since, ctx.project) : events)
    .filter((e) => typeof e.room_id === 'string' && ctx.allowedRooms.has(e.room_id));

  // ★ サーバの設定値を一緒に返す (#361)。クライアントはこれで「今の切断が予定どおりか」を
  //   自分で判定する。無いと値をハードコードするしかなく、サーバ側で max_age を変えた瞬間に
  //   **全ての切断が「想定外」に落ちて通知の嵐になる** (2026-08-01 の 120 秒実験で実例)。
  //   既存フィールドは不変なので、知らないクライアントは無視するだけで壊れない。
  // ★ events=1 なら数えた行そのものも返す (docs/12 §13.3、2026-11-20)。配達役に SSH 越しに起こされた別の PC の受け手は
  //   queue のファイルを持たないので、ここで watermark より後の id を知る。部屋のメンバー判定は数えるときと同じ
  const withEvents = req.query.events === '1';
  res.json({
    project: ctx.project,
    count: pending.length,
    max_age_ms: maxAgeMs(),
    heartbeat_ms: heartbeatMs(),
    ...(withEvents ? { events: pending } : {}),
  });
});

/**
 * GET /cc-queue/stream?project=X[&since=ID]
 *
 * NDJSON (1 event 1 行) を流し続ける。SSE ではない — `tail -F` と同じ「行が来る」形なので
 * 消費側 (Claude Code の Monitor) の扱いが変わらない。
 *
 * - `since` は **watermark ではなく受信済みカーソル**。切断中のイベントを拾えて、
 *   かつ「保留中の未処理が再提示され続ける」ことがない
 * - 無音時は heartbeat `{"__hb":1}` を流す。クライアントはパイプで捨てる (起床させない)
 * - 切断時は購読解除 + heartbeat 停止
 */
router.get('/stream', async (req, res) => {
  const ctx = await prepare(req, res);
  if (!ctx) return;
  // ★ 本体へ部屋を聞いている間に受け手が切れていたら登録しない (改善ループ 106)。close は 1 回しか出ず、
  //   下で付ける受け口には届かないので、登録すると寿命 (55 分) まで購読者に残り「受け手が並んだまま」を誤って鳴らす
  if (res.destroyed || req.socket.destroyed) return;

  const { project, allowedRooms } = ctx;

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',   // nginx の proxy buffering を明示的に切る
  });
  res.flushHeaders?.();

  // 先に購読を登録する: backlog を書いている間に来たイベントも落とさない
  // (NDJSON なので順序が多少前後しても、消費側は id で判断できる)
  //
  // ★ id / connectedAt / lastHbAt は切断を突き合わせるための計器 (#359 follow-up)。
  //   id が無いと、購読者が 2 本あるとき removed 行がどちらのものか決まらない。
  const sub: CcSubscriber = {
    project, allowedRooms, sink: res,
    id: randomUUID().slice(0, 6),
    connectedAt: Date.now(),
  };
  addSubscriber(sub);

  const since = typeof req.query.since === 'string' ? req.query.since : undefined;
  const backlog = backlogSince(readEvents(project), since, project)
    .filter((e) => typeof e.room_id === 'string' && allowedRooms.has(e.room_id));
  for (const ev of backlog) res.write(JSON.stringify(ev) + '\n');

  const hb = setInterval(() => {
    // ★ 書けたときだけ時刻を進める。write が投げた後も進めると、届いていない heartbeat を
    //   「送った」ことにしてしまい、hb_age が実際より小さく出る (= 測定が甘い方へずれる)。
    try {
      res.write('{"__hb":1}\n');
      sub.lastHbAt = Date.now();
    } catch { /* close 側で片付く */ }
  }, heartbeatMs());

  // 寿命が来たらこちらから閉じる。クライアントの再接続ループが再ログイン + 再認可する
  const maxAge = maxAgeMs();
  let expiry: NodeJS.Timeout;

  const cleanup = () => {
    clearInterval(hb);
    clearTimeout(expiry);
    removeSubscriber(sub);
  };

  expiry = setTimeout(() => {
    logger.info(`[cc-stream] 最大寿命 (${Math.round(maxAge / 1000)}s) に達したため切断します: project=${project} id=${sub.id} — クライアントが再接続して認可を取り直します`);
    // ★ 閉じる前に**理由**を伝える (#366)。これが無いと、クライアントは
    //   「経過秒が寿命に近いか」で理由を逆算するしかない。その逆算は
    //   **`date +%s` が単調増加する**という前提に乗っていて、成り立たない。
    //   実際 2026-08-02 に別マシンで SEC=3298 と記録され、寿命切断が「想定外」として
    //   通知された (サーバ側の実測は 3300 秒ちょうど。2 台の時計が 55 分で 2 秒ずれていた)。
    //   理由を知っているのはサーバだけなので、サーバが配る。
    //   ★ end() より先に書くこと。閉じた後では届かない。
    //
    // ★ 送出結果を残す (2026-08-13 切断調査)。silent catch だと **「送った」と「出た」の
    //   区別が付かない**。8/12 22:48 に「寿命の直後なのに予告が届いていない」が起きたとき、
    //   こちらは「書きに行った」までしか言えず、Mac 側は「受けていない」しか言えなかった。
    //   → どちらで消えたかが、両側を突き合わせても決まらない。
    //   Mac 側は同日 hb_age (最後に heartbeat を受けてからの経過) を足した。これはその対。
    //
    //   読み方:
    //   - accepted=false は**失敗ではない**。「内部バッファに積まれた」= 相手が吸えていない兆候
    //   - pending_before は **書く前に**溜まっていた未送出バイト数。溜まっていれば drain していない
    //   - destroyed=true は「既に死んだ接続に書いた」= タイマーが空に向かって撃った
    //
    // ★★ pending は必ず write の **前** に読むこと (2026-08-14 に実運用で判明)。
    //   後で読むと「いま書いた __bye 行 + chunked 枠」が必ず入り、45 件すべてが 59B 固定になった。
    //   自分が書いた分を数えていたので、**「詰まっていなかった」が証拠ゼロで常に成立**する。
    //   測っていないものを測ったことにする形なので、名前も pending_before にして誤読を防ぐ。
    const pendingBefore = res.writableLength;
    const byeLine = JSON.stringify({ __bye: { reason: 'max_age', expect_back_ms: MAX_AGE_EXPECT_BACK_MS } }) + '\n';
    let accepted: boolean | string = 'throw';
    try {
      accepted = res.write(byeLine, (err?: Error | null) => {
        // flush 時のエラー。write の戻り値では拾えない (非同期に失敗する)
        if (err) logger.warn(`[cc-stream] __bye の flush に失敗しました: project=${project} ${err.message}`);
      });
    } catch (err) {
      logger.warn(`[cc-stream] __bye の write が例外を投げました: project=${project} ${err instanceof Error ? err.message : String(err)}`);
    }
    logger.info(`[cc-stream] __bye 送出: project=${project} id=${sub.id} reason=max_age accepted=${accepted} pending_before=${pendingBefore}B destroyed=${res.destroyed}`);
    cleanup();
    res.end();
  }, maxAge);

  req.on('close', cleanup);
  res.on('close', cleanup);

  logger.info(`[cc-stream] 接続: project=${project} id=${sub.id} rooms=${allowedRooms.size} backlog=${backlog.length} max_age=${Math.round(maxAge / 1000)}s`);
});
