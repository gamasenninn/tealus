// .env を他 module の評価より先に確定させる (ESM は static import が先に全評価されるため、
// dotenv.config() の呼び出し位置では pool / JWT_SECRET 等に間に合わない — env.mts 参照)
import './env.mts';

import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import cors from 'cors';
import { Server } from 'socket.io';
import { createProxyMiddleware, errorResponsePlugin } from 'http-proxy-middleware';

import { logger } from './utils/logger.mts';
import { pool } from './db/pool.mts';
import { checkMigrations, findPendingMigrations } from './services/migrationCheck.mts';
import { setWebhookUndeliveredHandler } from './services/webhook.mts';
import { noticeAiUnreachable, isAgentWebhook } from './services/aiUnreachableNotice.mts';
import { ensureMediaDirs } from './utils/mediaSetup.mts';
import { MEDIA_ROOT } from './middleware/upload.mts';
import { runStartupEnvCheck } from './utils/envCheck.mts';
import {
  DEFAULT_MAX_FAILURES as LOGIN_THROTTLE_MAX_FAILURES,
  DEFAULT_WINDOW_MS as LOGIN_THROTTLE_WINDOW_MS,
} from './services/loginThrottle.mts';
import { loginThrottle } from './middleware/loginThrottle.mts';
import { requestLog } from './middleware/requestLog.mts';
import { router as ccQueueRoutes } from './routes/ccQueue.mts';
import { ccIntakeEnabled, describeCcIntake, learnAssistantSender, checkAgentIntake, warnIfAliasesNotCarried } from './services/cc/ccIntake.mts';
import { broadcastBye } from './services/cc/ccSubscribers.mts';
import { claimWriter, releaseWriter } from './services/cc/ccWriter.mts';
import { getCcQueueDir } from './services/cc/ccQueue.mts';
import { setupSocketHandlers } from './socket/index.mts';
import { setIo } from './io-registry.mts';
import { createSignalHandler, realSleep, realDeadline } from './utils/shutdown.mts';
import { notifyGatewayBye } from './utils/gatewayBye.mts';
import { describeProxyClose, endDownstream, isCcStreamPath } from './utils/ccStreamProxyLog.mts';
import { JWT_SECRET } from './middleware/auth.mts';
import jwt from 'jsonwebtoken';

import { router as lineRoutes, flushLineImageSets } from './routes/line.mts';
import { router as authRoutes } from './routes/auth.mts';
import { router as roomRoutes } from './routes/rooms.mts';
import { router as messageRoutes } from './routes/messages.mts';
import { router as mediaRoutes } from './routes/media.mts';
import { router as readRoutes } from './routes/read.mts';
import { router as pushRoutes } from './routes/push.mts';
import { router as userRoutes } from './routes/users.mts';
import { router as adminRoutes } from './routes/admin/index.mts';
import { router as voiceRoutes } from './routes/voice.mts';
import { router as memberRoutes } from './routes/members.mts';
import { router as transcriptionRoutes } from './routes/transcription.mts';
import { router as voiceAddressRoutes } from './routes/voiceAddress.mts';
import { router as searchRoutes } from './routes/search.mts';
import { router as botRoutes } from './routes/bot.mts';
import { roomRouter as tagRoomRoutes, messageRouter as tagMessageRoutes, globalRouter as tagGlobalRoutes } from './routes/tags.mts';
import { router as stampRoutes } from './routes/stamps.mts';
import { router as promptRoutes } from './routes/prompts.mts';
import { router as taskRoutes, botRouter as botTaskRoutes } from './routes/tasks.mts';   // docs/16 タスク一覧
import { applyStaticCacheHeaders, NO_STORE } from './utils/staticCache.mts';
import { mediaStatic } from './utils/mediaStatic.mts';
import { isMediaHidden } from './services/deletedMedia.mts';
import { errorHandler } from './middleware/errorHandler.mts';
import { router as versionRoutes } from './routes/version.mts';
import { router as configRoutes } from './routes/config.mts';
import { router as clientErrorRoutes } from './routes/clientErrors.mts';
import { router as ssoRoutes } from './routes/sso.mts';
import { agentUrl, rtcUrl, mcpHttpUrl } from './lib/upstream.mts';
import { errorText } from './utils/logFormat.mts';
import { installAsyncErrorCatch } from './middleware/asyncErrors.mts';
import { requesterAllowlist } from './services/requesterScope.mts';
import { runInRequest } from './db/userContext.mts';

// ★ リファクタリングループ 41: async の口の失敗も受け止める (Express 4 は拾わず、応答が返らなかった)。返すのは最後の errorHandler (#603)
installAsyncErrorCatch();

// 6/9 DoS crash fix: defense in depth global safety net
// (= 個別 async handler の try/catch 漏れに対する Node.js default exit 抑止、
//   socket/index.mts の room:join での Postgres 22P02 unhandledRejection で process kill した
//   事件に対する 2 層目の防御。root cause は個別 handler 側で fix 済)
process.on('unhandledRejection', (reason) => {
  const msg = (reason instanceof Error && reason.message) ? reason.message : String(reason);
  logger.error(`[unhandledRejection] ${msg}`);
  if (reason instanceof Error && reason.stack) logger.error(reason.stack);
});
process.on('uncaughtException', (err) => {
  logger.error(`[uncaughtException] ${err.message}`);
  if (err.stack) logger.error(err.stack);
  // exit せず continuation (= memory leak / state inconsistency risk と引き換えに crash 回避、
  //   root cause は 個別 handler 側で fix 必須、global は 観測 + last resort)
});

ensureMediaDirs(MEDIA_ROOT);
logger.info(`Media dirs ensured at ${MEDIA_ROOT}`);

// #228 採用者切り分け改善: OPENAI_API_KEY 等が空なら起動時に loud warn
runStartupEnvCheck(logger);

export const app = express();

// ★ #362 login のレート制限が鍵に使う IP を実物にする。
//   経路は client → Cloudflare → NAS(nginx) → 本体 なので、既定では req.ip が NAS の IP になり、
//   外から来た全員が同じ鍵に集まる = 攻撃者が 5 回失敗するだけで正規利用者を締め出せる。
//   TRUST_PROXY に「信頼する前段の IP」を入れると、そこから来たときだけ X-Forwarded-For を見る。
//   ★ 未設定なら X-Forwarded-For は信用しない (直接 origin を叩ける経路があるため、
//     無条件に信じると IP を詐称して制限をすり抜けられる)。
if (process.env.TRUST_PROXY) {
  app.set('trust proxy', process.env.TRUST_PROXY);
  logger.info(`[login-throttle] client ip source: X-Forwarded-For (TRUST_PROXY=${process.env.TRUST_PROXY})`);
} else {
  logger.warn('[login-throttle] TRUST_PROXY 未設定 — req.ip は前段プロキシの IP になります。'
    + 'リバースプロキシの内側で動かしているなら TRUST_PROXY を設定してください (#362)');
}
logger.info(`[login-throttle] ${LOGIN_THROTTLE_MAX_FAILURES} failures / ${LOGIN_THROTTLE_WINDOW_MS / 60000}min per (ip, login_id) — 成功はカウントしない`);

export const server = http.createServer(app);
export const io = new Server(server, {
  cors: {
    origin: process.env.NODE_ENV === 'production'
      ? false
      : ['http://localhost:5173', 'http://localhost:5174'],
    methods: ['GET', 'POST'],
  },
});
setIo(io);

// Middleware
// ★ 中の作りを名乗らない・形式の推測をさせない (セキュリティチェックループ 3 回目)。
//   ★ X-Frame-Options / CSP はマルチ画面・アプリパネルの埋め込みを確かめてから (承認待ち)
app.disable('x-powered-by');
// #673 RLS (docs/17 §3.3): 要求の中の印。利用者は authenticate が載せる
app.use((_req, _res, next) => runInRequest(() => next()));
app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.use(cors());

// ★ #650 CC ブリッジの取りに来る口 (docs/14 §5.3)。CC_INTAKE=server のときだけ本体が答え、それ以外は下の中継へ素通りする。
//   URL は今までと同じ (/agent-api/cc-queue/*・/agent-api/agent/cc-projects)。中継より前に置く
app.use('/agent-api', ccQueueRoutes);

// Agent Server proxy（express.json() より前に配置 — body をパースせずに転送するため）
//
// ★ cc-stream (長時間接続) だけ切断ログを出す (#359 B-1)。この 3000 番は 8 月の
//   切断調査の間ずっと無言で、「何も起きていない」と「記録していない」が区別できなかった。
//   ここで書くのは **どちら側が先に閉じたか** だけ。原因は分からないので書かない。
//   ★★ 全 API に付けない —— 短命リクエストの行に埋もれた計器は無いのと同じ。
//
// ★ plugins に errorResponsePlugin を明示する (2026-08-30)。
//   http-proxy-middleware は **`on.error` を渡すと既定の errorResponsePlugin を読み込まない**
//   (`dist/get-plugins.js` にコメント付きで明記)。下の on.error は記録しか
//   しないので、agent-server が落ちている間に来た要求は **応答が返らないまま**
//   nginx の proxy_read_timeout 60s まで掴まれていた (実測 60.04s)。
//   ★★ ダウンは 4〜6 秒。罰が 60 秒で、10 倍の非対称だった。
//   ★★★ 自前で 504 を書かないのは、写像 (ECONNREFUSED→504 等) をこちらに焼き込むと
//   ライブラリが変えたとき黙ってずれるため。plugins は既定の後ろに足されるので、
//   記録 (on.error) → 応答 (plugin) の順で **両方走る**。
//   挙動は __tests__/integration/proxyErrorResponse.test.mts で固定。
// ★ webhook の受け口は中継しない (2026-10-01)。本体は agent-server へ直接 (localhost) 送るので、
//   外から /agent-api を通って届く必要はない。agent-server の道選びは大文字小文字を区別しないので、
//   デコード・連続する / の畳み込み・小文字化をしてから判定する
app.use('/agent-api', (req, res, next) => {
  let p: string;
  try { p = decodeURIComponent(req.path); } catch { return res.status(400).json({ error: 'Bad request' }); }
  p = p.replace(/\/+/g, '/').toLowerCase();
  if (p === '/webhook' || p.startsWith('/webhook/')) return res.status(404).json({ error: 'Not found' });
  next();
});

// ★ #564 agent-server の中継 (/tealus-scoped/<鍵>) は同じマシンの AI の道具のための口。外から本体経由で届かせない
app.use('/agent-api/tealus-scoped', (_req, res) => { res.status(404).json({ error: 'この道は中継しません' }); });
app.use('/agent-api', createProxyMiddleware({
  target: agentUrl(),   // ★ #556 AGENT_URL で別コンテナにも向けられる
  pathRewrite: { '^/agent-api': '' },
  changeOrigin: true,
  plugins: [errorResponsePlugin],
  on: {
    proxyReq: (_proxyReq, req, res) => {
      if (!isCcStreamPath(req.url ?? '')) return;
      // ★ ua は接続時に確保する。res の close 時に req.headers を読むと、
      //   経路によっては既に片付いていることがある (2026-09-02)
      const facts = {
        url: req.url ?? '',
        startedAt: Date.now(),
        bytes: 0,
        ua: req.headers['user-agent'],
        // ★ Cloudflare の edge (colo) を残す (2026-09-11)。切断区間は 9/02 に
        //   「Cloudflare か NAS nginx」まで絞れたが、決定打の NAS のログは判断待ちで触れない。
        //   ★★ NAS を触らずに測れる残りがこれ —— Mac 側が edge の移動 (SYD / WAW / PDX) を
        //   観測しているので、**切断が colo と相関するか**を既存経路だけで測れる。
        //   ★★★ ua と同じく**クライアントが送ってきた値**で、偽装できる (詳細は ccStreamProxyLog)。
        cfRay: req.headers['cf-ray'] as string | undefined,
      } as {
        url: string; startedAt: number; bytes: number;
        upstreamClosedAt?: number; error?: string; ua?: string; cfRay?: string;
      };
      // ★ 1 リクエストに 1 つだけ持たせる。proxyRes / error / close の 3 か所から書き込む
      (req as unknown as { _ccProxyFacts?: typeof facts })._ccProxyFacts = facts;
      // ★ 下流が閉じた時刻は取らない。req.on('close') は「リクエストを読み終えた時刻」で、
      //   GET は即完了するため常に 0 秒になる (2026-08-23 に実測 3 本とも +0.000s)。
      //   向きは res が閉じた時点の gap で決める (ccStreamProxyLog.mts 参照)。
      // ★★ 書き出しは res の close 1 か所に集約する (2 か所から出すと件数が倍になる)
      res.on('close', () => {
        logger.info(describeProxyClose({ ...facts, now: Date.now(), resFinished: res.writableFinished }));
      });
    },
    proxyRes: (proxyRes, req, res) => {
      const facts = (req as unknown as {
        _ccProxyFacts?: { bytes: number; upstreamClosedAt?: number };
      })._ccProxyFacts;
      if (!facts) return;
      // pipe で既に flowing なので、listener を足しても取りこぼさない (観測だけ)
      proxyRes.on('data', (chunk: Buffer) => { facts.bytes += chunk.length; });
      proxyRes.on('close', () => {
        facts.upstreamClosedAt ??= Date.now();
        // ★ 上流が消えたら下流も閉じる。放っておくと nginx の proxy_read_timeout 60s が
        //   切るまで、クライアントは死んだ上流に繋がったままになる (2026-08-23 実測 59.78s)。
        endDownstream(res);
      });
    },
    error: (err, req) => {
      const facts = (req as unknown as { _ccProxyFacts?: { error?: string } })._ccProxyFacts;
      if (facts) facts.error ??= err.message;
    },
  },
}));

// tealus-mcp HTTP transport proxy (#264 Phase 1 alpha)
// Express の app.use('/mcp', ...) は req.url から /mcp prefix を strip するので、
// tealus-mcp 側 (/mcp で listen) に正しく届けるため pathRewrite で re-add する。
// /agent-api / /rtc は target が root path で listen しているので strip 動作で OK だが、
// tealus-mcp は /mcp namespace に揃えているため逆方向の rewrite が必要。
// 認証は pass-through、tealus-mcp 側で JWT_SECRET 共有検証 (fail-fast 401)。
app.use('/mcp', createProxyMiddleware({
  target: mcpHttpUrl(),   // ★ #556
  changeOrigin: true,
  pathRewrite: (path) => '/mcp' + path,
}));

// ★ リファクタリングループ 45 (12-01 小野さん判断 B): 頼んだ人の印つきの呼び出し (AI の道具) は、許した口だけ。/api のどの口より前
app.use('/api', requesterAllowlist);

// LINE Bridge (#288 Phase 1): signature verify 用に raw body 必須、express.json() より前に register
// (= json parser が global で先に走ると req.body が parsed object 化、raw bytes 失われて HMAC 計算 fail)
// routes/line.mts は LINE 公式 spec 準拠で常に 2xx 返却 (= 6/4 200 fix、webhook auto-suspend 防止)
app.use('/api/line', express.raw({ type: 'application/json' }), lineRoutes);

// ★ 受け取る大きさは socket (1MB) と揃える (改善ループ 19 回目)。既定の 100KB では、日本語は約 3 万 4 千字で
//   本文の決まり (5 万字) より先に 413 になり、理由の分からない文が返っていた
app.use(express.json({ limit: '1mb' }));

// API リクエストログ (断られた要求と変更には「誰が」を残す。middleware/requestLog.mts)
app.use(requestLog);

// Routes
// (LINE route は app.use(express.json()) より前に登録済、上部参照)
app.use('/api/config', configRoutes);
app.use('/api/version', versionRoutes);
app.use('/api/client-errors', clientErrorRoutes);   // #525 画面のエラーを本体のログへ (認証不要)
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/sso', ssoRoutes);   // ブラウザから「Tealus でログイン」(docs/11 §5.5)
app.use('/api/rooms', roomRoutes);
app.use('/api/rooms/:id/messages', messageRoutes);
app.use('/api/rooms/:id/media', mediaRoutes);
app.use('/api/rooms/:id/read', readRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/rooms/:id/voice', voiceRoutes);
app.use('/api/rooms/:id/voice-address-candidates', voiceAddressRoutes);
app.use('/api/rooms/:id/members', memberRoutes);
app.use('/api/messages/:id/transcription', transcriptionRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/bot/tasks', botTaskRoutes);   // ★ /api/bot より前 (bot の口の部屋の検査を通さない。頼んだ人の印が要る、docs/16 §4.2)
app.use('/api/bot', botRoutes);
app.use('/api/rooms/:id/tags', tagRoomRoutes);
app.use('/api/messages/:id/tags', tagMessageRoutes);
app.use('/api/tags', tagGlobalRoutes);
app.use('/api/stamps', stampRoutes);
app.use('/api/rooms/:id/prompts', promptRoutes);

// Static media files
// ★ 本体と切り離して開かせる (utils/mediaStatic.mts)。★ #601 削除した投稿だけが使っていた添付は 404
app.use('/media', mediaStatic(process.env.MEDIA_ROOT || path.join(import.meta.dirname, '../../media'), { isHidden: (rel) => isMediaHidden(rel) }));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// RTC Server proxy（mediasoup 実験サーバーに転送）
const rtcProxy = createProxyMiddleware({
  target: rtcUrl(),   // ★ #556
  pathRewrite: { '^/rtc': '' },
  changeOrigin: true,
  // ★ 取り次いだ印 (X-Forwarded-For) を付ける (2026-10-27 小野さん判断、D の続き)。rtc-server は「同じマシンから直接・見出し無し」を
  //   古い読み上げの送りとして鍵なしで通すので、付けないと社内 LAN から本体を直接開いた接続がそれに見えていた (ws の upgrade にも効く)
  xfwd: true,
});
app.use('/rtc', rtcProxy);

// Dashboard static files（/system パス、client SPA fallback より前に配置）
const dashboardDistPath = path.join(import.meta.dirname, '../../dashboard/dist');
app.use('/system', express.static(dashboardDistPath, { setHeaders: applyStaticCacheHeaders }));
// #247: /system (trailing slash なし) も /system/* も index.html を返す
// (client SPA fallback に流れて React Router で / リダイレクトされる bug 防止)
app.get(['/system', '/system/*'], (req, res) => {
  res.sendFile(path.join(dashboardDistPath, 'index.html'), { headers: { 'Cache-Control': NO_STORE } });
});

// Serve built React app (production)
// #355 キャッシュ方針はファイルの性質で分ける (index.html/sw = no-store, ハッシュ付き assets = immutable)
const clientDistPath = path.join(import.meta.dirname, '../../client/dist');
app.use(express.static(clientDistPath, { setHeaders: applyStaticCacheHeaders }));
// SPA fallback — all non-API routes return index.html
const clientIndexPath = path.join(clientDistPath, 'index.html');
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/media/') || req.path.startsWith('/socket.io/') || req.path.startsWith('/system/') || req.path.startsWith('/agent-api/') || req.path.startsWith('/rtc/') || req.path === '/mcp' || req.path.startsWith('/mcp/')) {
    return next();
  }
  // ★ 改善ループ 146: 拡張子つきの道 (sw.js・assets の .js/.css・画像など) で無いものは 404。
  //   index.html で答えるとブラウザが HTML を sw として断る (ビルドの最中に開いた 2 回、11-23・11-27)
  if (/\.(?:js|mjs|css|map|json|webmanifest|png|jpe?g|gif|svg|ico|webp|woff2?|txt|wasm)$/i.test(req.path)) {
    // no-store: 途中の CDN に 404 を覚えさせない (ビルドが終われば次の読み込みで届くように)
    return res.status(404).set('Cache-Control', NO_STORE).type('text').send('Not Found');
  }
  // Dev mode では client 未ビルドなので分かりやすいメッセージを返す（通常は Vite dev server 経由でアクセス）
  if (!fs.existsSync(clientIndexPath)) {
    return res.status(503).type('html').send(
      // ★ 日本語を先に (2026-10-29。初めて立てる人が最初に見る画面が英語だけだった)。英語は残す (OSS の利用者向け)
      '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;padding:2em;max-width:640px">'
      + '<h1>Tealus の本体は動いていますが、画面がまだビルドされていません</h1>'
      + '<p>本番で使うときは、先に画面をビルドしてください: <code>cd client &amp;&amp; npm install</code> (ビルドも走ります)</p>'
      + '<p>開発中は Vite の開発サーバーを開いてください: <a href="http://localhost:5173">http://localhost:5173</a></p>'
      + '<hr>'
      + '<h2>Tealus server is running, but the client is not built</h2>'
      + '<p>Access the Vite dev server for development: <a href="http://localhost:5173">http://localhost:5173</a></p>'
      + '<p>For production, build the client first: <code>cd client &amp;&amp; npm run build</code></p>'
      + '</body></html>'
    );
  }
  // SPA fallback も更新の入口なので保存させない (#355)
  res.sendFile(clientIndexPath, { headers: { 'Cache-Control': NO_STORE } });
});

// ★ #603 想定外の失敗の受け口 (中身を返さない)。★ 必ず全部の口の後ろ (一番最後) に付けること
app.use(errorHandler);

// Socket.IO handlers (set up in tests or on direct run)
setupSocketHandlers(io);

// RTC WebSocket upgrade（/rtc/ws パスのみ、Socket.IO と競合しない）
server.on('upgrade', (req, socket, head) => {
  if (req.url && req.url.startsWith('/rtc/')) {
    rtcProxy.upgrade!(req, socket as import('node:net').Socket, head);
  }
});

// Build artifact sanity check (採用者保護、#234 同型 pattern)
// client/dist や dashboard/dist が無ければ production-style access で 503 / 空白 になるため
// 起動時に loud warn して採用者の install/setup の moor 状態を可視化する
function checkBuildArtifacts(): void {
  const checks = [
    {
      name: 'client',
      path: path.join(import.meta.dirname, '../../client/dist/index.html'),
      hint: 'cd client && npm install (postinstall で auto-build)',
    },
    {
      name: 'dashboard',
      path: path.join(import.meta.dirname, '../../dashboard/dist/index.html'),
      hint: 'cd dashboard && npm install (postinstall で auto-build)',
    },
  ];
  for (const c of checks) {
    if (!fs.existsSync(c.path)) {
      logger.warn(`[build-check] ${c.name}/dist/index.html が見つかりません — ${c.hint}`);
      logger.warn(`[build-check]   production-style access (server 経由 SPA serve) が動作しません。dev mode (vite dev server) を使うなら無視可。`);
    }
  }
}

// Start server (only when run directly, not in tests)
if (import.meta.main) {
  const PORT = process.env.PORT || 3000;
  // ★ AI に届かなかった便に部屋へ 1 行返す (2026-10-30 小野さん判断 C)。webhook から直接 import すると輪になるので、ここで差し込む
  setWebhookUndeliveredHandler((eventType, roomId, payload, url) => {
    if (!isAgentWebhook(url)) return;   // ★ AI 以外の受け口の失敗では知らせない (改善ループ 30)
    void noticeAiUnreachable(eventType, roomId, payload as Parameters<typeof noticeAiUnreachable>[2]);
  });
  checkBuildArtifacts();

  // ★ #650 CC ブリッジの受け付け (docs/14 §6)。札を取るのは import.meta.main の中だけ (テストは app.mts を import する)
  logger.info(describeCcIntake());
  if (!ccIntakeEnabled()) {
    // 戻したとき: 前の自分 (CC_INTAKE=server だった本体) が強制終了で残した札を外す (agent-server が次の便で取れるように、§6)
    try { releaseWriter(getCcQueueDir()); } catch { /* noop */ }
  } else {
    try {
      const c = claimWriter(getCcQueueDir());
      if (!c.ok) logger.error(`[cc-queue] ★ 受け箱の持ち主が ${c.holder.process} (pid=${c.holder.pid}) のままです。agent-server も CC_INTAKE=server で起こし直してください (このままでは本体は受け箱に書きません、docs/14 §6)`);
    } catch (err) {
      logger.error(`[cc-queue] 受け箱の札を取れませんでした: ${errorText(err)}`);
    }
    warnIfAliasesNotCarried(path.join(import.meta.dirname, '..', '..', 'agent-server', 'config', 'cc-aliases.json'));
    // アシスタントの口座を聞き、agent-server が受け付けをやめているかも確かめる (§4・§6)。
    // agent-server が後から上がることもあるので、取れるまで最初の 10 分は 1 分おき、そのあとは 5 分おきに聞き続ける
    let tries = 0;
    let skewChecked = false;
    const ask = async (): Promise<void> => {
      tries++;
      const token = () => jwt.sign({ id: 'tealus-server', login_id: 'SYSTEM' }, JWT_SECRET, { expiresIn: 60 });
      const id = await learnAssistantSender(agentUrl(), token());
      if (!skewChecked) skewChecked = (await checkAgentIntake(agentUrl(), token())) !== 'unreachable';
      if (tries === 10 && !id) logger.info('[cc-queue] アシスタントの口座をまだ聞けていません (agent-server を使っていなければ問題ありません)。'
        + '使っているなら、聞けるまでアシスタントの投稿も班を起こします。確実に止めるなら CC_SKIP_SENDER_IDS に書く');
      if (!id || !skewChecked) setTimeout(() => { void ask(); }, tries < 10 ? 60_000 : 5 * 60_000).unref();
    };
    void ask();
  }

  // #368 停止時に止める watcher。起動時に読み込んだ module をそのまま覚えておく
  // (ここで static import すると、モジュール読込時に env を読む都合 (docs/05 §2a) と
  //  起動順が変わるため、既存の動的 import の結果を捕まえる形にしている)
  let capabilityWatcher: typeof import('./services/capabilityWatcher.mts') | null = null;
  let organonWatcher: typeof import('./services/organonWatcher.mts') | null = null;
  let roomTriggers: typeof import('./services/roomTriggerRunner.mts') | null = null;
  let watchdogs: typeof import('./services/watchdogRunner.mts') | null = null;
  let loginThrottlePruneTimer: NodeJS.Timeout | null = null;

  // ★ #585 起動時の拾い直しは、受付を始める前に作られた行だけを拾う (その後に届いた投稿は自分で文字起こしを始めるので、拾うと二重になる)
  const recoverBefore = new Date();
  const startListening = () => server.listen(PORT, () => {
    logger.info(`Tealus server running on port ${PORT}`);
    // #334: 未適用 migration の loud warn (採用者保護)。辞書テーブル不在を起動時に可視化
    // (silent degrade 防止)。稼働は止めない — warn のみ。
    // ★ v0.11.0 の監査: 台帳とファイルも突き合わせる (034〜040 の流し忘れが起動ログに出なかった)
    void checkMigrations({
      query: (sql) => pool.query(sql), warn: (m) => logger.warn(m),
      listFiles: () => fs.readdirSync(path.join(import.meta.dirname, 'db/migrations')).filter((f) => f.endsWith('.sql')).sort(),
    })
      .catch((err) => logger.warn(`[migration-check] 確認をスキップ: ${errorText(err)}`));
    // rtc-server reachability の動的検出を開始
    import('./services/capabilityWatcher.mts').then(cw => { capabilityWatcher = cw; cw.start(io); });
    // #327: dictionary テーブルの vocab を in-memory オーバーレイに読み込む (空/不達なら file フォールバック)
    import('./services/transcriptionConfig.mts')
      .then(tc => tc.refreshVocabFromTable())
      .catch((err) => logger.warn(`[dictionary] initial vocab refresh failed: ${errorText(err)}`));
    // #331: organon dock watcher。organon.ttl (RDF 契約) の到着で辞書テーブルへ pull + overlay reload。
    // 起動時に 1 回 pull するので上の initial refresh を subsume する (ORGANON_TTL_PATH 未設定なら no-op)。
    import('./services/organonWatcher.mts').then(ow => { organonWatcher = ow; ow.start(); });
    // #382 ルームトリガー: 条件が満たされたら定型メッセージを投稿する。
    // 設定 (server/config/room-triggers.json) が無ければ何もしない = 既定では止まったまま。
    import('./services/roomTriggerRunner.mts')
      .then(rt => { roomTriggers = rt; rt.startRoomTriggers(); })
      .catch((err) => logger.warn(`[room-triggers] 起動に失敗: ${errorText(err)}`));
    // #595 見張り: 来るはずのもの (バックアップ・通話履歴・無線) が来ないとき業務メモに 1 回だけ知らせる (docs/09)。
    // 設定 (server/config/watchdogs.json) が無ければ何もしない。
    import('./services/watchdogRunner.mts')
      .then(wd => { watchdogs = wd; wd.startWatchdogs(); })
      .catch((err) => logger.warn(`[watchdogs] 起動に失敗: ${errorText(err)}`));
    // #536 整えている途中で前のプロセスが落ちた文字起こしを整え直す (「AIが文章を整えています…」のまま止まっていた)
    import('./services/transcriptionRecovery.mts')
      // ★ #579 音を文字にしている途中 (pending / transcribing) で止まったものもやり直す (「⏳ 文字起こし中...」のまま止まっていた)
      .then(async tr => { await tr.recoverStuckFormatting({ io, startedAt: recoverBefore }); await tr.recoverStuckTranscribing({ io, startedAt: recoverBefore }); })
      .catch((err) => logger.warn(`[transcription-recovery] 起動時の整え直しに失敗: ${errorText(err)}`));
    // ★ 2026-10-16 30 日送り直されない通知の宛先を外す (入れ直しなどで置き去りになった宛先へ送り続けていた)。
    //   画面は表に出たときにも送り直すので、使っている端末は外れない。外れても開き直せば戻る
    import('./services/push.mts')
      .then(p => p.startPushStaleSweep())
      .catch((err) => logger.warn(`[push] 古い宛先の掃除の起動に失敗: ${errorText(err)}`));
    // #362 login の失敗カウンタの掃除。★ 口は外から到達できるので鍵は攻撃者が自由に作れる。
    //   窓を過ぎた鍵を定期的に落とす (上限での追い出しもあるが、平時はこちらで減る)。
    loginThrottlePruneTimer = setInterval(() => loginThrottle.prune(), LOGIN_THROTTLE_WINDOW_MS);
    loginThrottlePruneTimer.unref();  // ★ 停止を妨げない (#368 graceful shutdown)
  });

  // ★ 未適用の migration があれば起動しない (2026-10-30 小野さん判断 2)。10-29 19:45 に migrate より先に起動し、
  //   新しい列を読むログインが 25 秒すべて 500 になった (起動後の warn は誰も見ていなかった)。
  //   ★ 判定できない (台帳が無い・DB に届かない) ときは止めない。止めるのは未適用が確かなときだけ
  const migrationsDir = path.join(import.meta.dirname, 'db/migrations');
  void findPendingMigrations({
    query: (sql) => pool.query(sql),
    listFiles: () => fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort(),
    onSkip: (reason) => logger.warn(`[migration-check] 未適用かどうかを確かめられないまま起動します: ${reason}`),
  }).then((pending) => {
    if (pending && pending.length > 0) {
      logger.error(`[migration-check] ★ 未適用の migration が ${pending.length} 件あるので起動しません: ${pending.join(', ')}`);
      logger.error('[migration-check]   cd server && npm run migrate を実行してから、もう一度起動してください');
      setTimeout(() => process.exit(1), 500);   // ★ 記録をファイルへ書き切ってから終える
      return;
    }
    // ★ 通ったときも 1 行残す。無言だと「確かめて通った」と「確かめられずに通った」が見分けられない (改善ループ 30)
    if (pending !== null) logger.info('[migration-check] 未適用の migration は 0 件');
    startListening();
  });

  // ★ #368 graceful shutdown。これが無いと停止時にハンドラを通らずプロセスが死に、
  //   接続・タイマー・DB プールが後始末されない。とくに cc-queue の**中継**は
  //   本体サーバのプロセスが握っているため、別マシンの CC セッションが予告なしで切れる
  //   (2026-08-04 に `curl=92` = HTTP/2 ストリーム破損として実測)。
  //   ★ 登録は import.meta.main の中だけ — app.mts は test が import するので、
  //     トップレベルで process.on すると test 実行中にハンドラが登録される。
  const onSignal = createSignalHandler({
    log: (m) => logger.info(m),
    warn: (m) => logger.warn(m),
    // ★ 予告は「中継が生きているうち」に通す。接続を切ってからでは届かない
    notifyGateway: async () => {
      // ★ #650 本体が受け付けているなら、購読者は本体が持っている。自分で __bye を書き、札を手放す (docs/14 §5.3・§6)
      if (ccIntakeEnabled()) {
        const n = broadcastBye('shutdown', parseInt(process.env.CC_SHUTDOWN_EXPECT_BACK_MS || process.env.CC_GATEWAY_EXPECT_BACK_MS || '', 10) || 30000);
        if (n > 0) logger.info(`[shutdown] cc-queue の購読者 ${n} 件に再起動を予告しました`);
        try { releaseWriter(getCcQueueDir()); } catch { /* noop */ }
        return;
      }
      const notified = await notifyGatewayBye({
        baseUrl: agentUrl(),   // ★ #556
        secret: JWT_SECRET,
        expectBackMs: parseInt(process.env.CC_GATEWAY_EXPECT_BACK_MS || '', 10) || 30000,
      });
      if (notified > 0) logger.info(`[shutdown] cc-queue の購読者 ${notified} 件に再起動を予告しました`);
    },
    stopTimers: () => {
      capabilityWatcher?.stop(); organonWatcher?.stop(); roomTriggers?.stopRoomTriggers(); watchdogs?.stopWatchdogs();
      if (loginThrottlePruneTimer) { clearInterval(loginThrottlePruneTimer); loginThrottlePruneTimer = null; }
    },
    // ★ 改善ループ 46: LINE の画像の束を投稿してから止める (DB と Socket.IO が生きているうち)
    flushPending: async () => {
      const n = await flushLineImageSets();
      if (n > 0) logger.warn(`[shutdown] 貯まり中の LINE の画像の束 ${n} 件を投稿しました (揃う前に止めたので欠けていることがあります)`);
    },
    // ★ server.close() は await しない — cc-queue の中継は終わらないので callback が来ない
    closeServer: () => { server.close(); },
    closeConnections: () => { server.closeAllConnections(); },
    closeIo: () => { io.close(); },
    endPool: () => pool.end(),
    sleep: realSleep,
    deadline: realDeadline,
    exit: (code) => process.exit(code),
  });
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  // ★ 改善ループ 49 (2026-11-13): Windows では窓・タブを閉じると SIGHUP が来る (Node の文書。約 10 秒後に Windows が強制終了。
  //   停止の上限は 5 秒なので間に合う)。以前は Ctrl+C のときしか後始末 (LINE の束の投稿・購読者への予告) が走らなかった。
  //   ★ Windows の再起動で SIGHUP が来るかは確かめていない (11-13 01:11 の予告なしの再起動ではログに [shutdown] が出なかった)
  process.on('SIGHUP', onSignal);
  process.on('SIGBREAK', onSignal);   // Ctrl+Break

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`Port ${PORT} は既に使用中です。`);
      logger.error('既存のプロセスを停止してから再起動してください:');
      logger.error(`  Linux/Mac:  lsof -ti:${PORT} | xargs kill -9`);
      logger.error(`  Windows:    netstat -ano | findstr :${PORT}`);
      logger.error('              (PID 確認後 taskkill /F /PID <pid>)');
      process.exit(1);
    }
    logger.error('Tealus server start error:', err);
    process.exit(1);
  });
}
