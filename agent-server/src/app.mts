/**
 * Express app 定義（サーバー起動は index.mts で行う）
 */
// config を最初に import (dotenv.config() を他 module 評価より先に走らせる)
import * as config from './config.mts';
import express from 'express';
import cors from 'cors';
import { router as webhookRoutes, keepRawBody } from './webhook/routes.mts';
import { router as settingsRoutes } from './routes/settings.mts';
import { router as logsRoutes } from './routes/logs.mts';
import { router as ttsRoutes } from './routes/tts.mts';
import { router as agentRoutes } from './routes/agent.mts';
import { router as voiceChatRoutes } from './routes/voiceChat.mts';
import { authenticate } from './middleware/auth.mts';
import { requestLog } from './middleware/requestLog.mts';
import { createConfigAuthz, classifyLogsRequest, classifyAgentRequest, classifyVoiceChatRequest, classifyTtsRequest } from './lib/configAuthz.mts';
import { createScopedProxy } from './routes/scopedProxy.mts';
import { createLhRequesterKeyRoute } from './routes/lhRequesterKey.mts';
import { issueScopedToken } from './lib/requesterContext.mts';
import { errorHandler } from './middleware/errorHandler.mts';

export const app = express();
// ★ #564 AI の道具のための中継。本文をそのまま本体へ流すので express.json より前に置く
app.use('/tealus-scoped', createScopedProxy({ upstream: () => config.TEALUS_API_URL }));
// ★ 本体の webhook は投稿の本文を丸ごと載せる (改善ループ 19 回目)。既定の 100KB では日本語約 3 万 4 千字で 413 になり、
//   本体は 4xx をやり直さないので AI が起動しなかった。本文の決まり (5 万字) が入る大きさにする
// ★ 構造の見直し 15 (12-14): webhook の署名を生の本文で確かめるため、本文を残す (keepRawBody)
app.use(express.json({ limit: '1mb', verify: keepRawBody }));
// LH の CLI に頼んだ人の鍵を出す口 (docs/18 §8 の 10)。合言葉が無ければ 404。本体の /agent-api/lh は本体が断る
app.use('/lh', createLhRequesterKeyRoute({
  secret: () => config.LH_CLI_SECRET,
  allowedUserIds: () => config.LH_TEST_USER_IDS,
  issue: (id, { dryRun, localRun }) => issueScopedToken(id, { dryRun, localRun }),
  // ★ 12-20 小野さん「A」: 本人のログインの鍵の持ち主を本体に聞く (docs/18 §5.4)
  verifyUser: async (userToken) => {
    const r = await fetch(`${config.TEALUS_API_URL}/api/auth/me`, { headers: { Authorization: `Bearer ${userToken}` }, signal: AbortSignal.timeout(10_000) });
    if (r.status === 401) return null;
    if (!r.ok) throw new Error(`本体が ${r.status} を返しました`);
    const j = await r.json() as { user?: { id?: unknown; role?: unknown; is_bot?: unknown; must_change_password?: unknown } };
    return typeof j.user?.id === 'string' ? { id: j.user.id, role: String(j.user.role ?? ''), is_bot: j.user.is_bot === true, must_change_password: j.user.must_change_password === true } : null;
  },
  scopedBase: () => `http://127.0.0.1:${config.PORT}/tealus-scoped`,
}));
app.use(cors());
// 断られた要求と変更には「誰が」を残す (改善ループ 9 回目の B・C)。★ /tealus-scoped は上で先に返るので通らない
app.use(requestLog);

// Health check（認証不要）
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'tealus-agent-server',
    timestamp: new Date().toISOString(),
  });
});

// 公開 config（認証不要）— server の /api/config から呼ばれ、resolved な TTS provider を返す。
// client は build 時 env を持たない設計なので、ここが TTS_PROVIDER の真の情報源。
app.get('/public-config', (req, res) => {
  res.json({ tts_provider: config.TTS_PROVIDER });
});

// Webhook endpoint（認証不要、HMAC署名で別途検証）
app.use('/webhook', webhookRoutes);

// Config API（認証必要）
// ★ #458 (2026-09-26): 署名だけでなく、**だれが触ってよいか**をここで判断する。
//   事実は利用者自身の鍵で本体 (GET /api/auth/authz) に聞く。決まりは lib/configAuthz.mts の 1 か所
app.use('/config', authenticate, createConfigAuthz({ apiUrl: config.TEALUS_API_URL }), settingsRoutes);

// Logs API（認証必要）
// ★ #459: ログには全ルームの本文 (道具の結果) が入る → 管理者だけ。判断は /config と同じ表
app.use('/logs', authenticate, createConfigAuthz({ apiUrl: config.TEALUS_API_URL, classify: classifyLogsRequest }), logsRoutes);

// TTS API（認証必要）— #155 個人読み上げ用
app.use('/tts', authenticate, createConfigAuthz({ apiUrl: config.TEALUS_API_URL, classify: classifyTtsRequest }), ttsRoutes);

// Agent control API（認証必要）— #250 Deep agent cancel
// ★ #459: cancel はそのルームのメンバーだけ (identity はログインだけ、cc-projects は社内の人だけ #494)
app.use('/agent', authenticate, createConfigAuthz({ apiUrl: config.TEALUS_API_URL, classify: classifyAgentRequest }), agentRoutes);

// #405 Realtime 音声会話（認証必要）— docs/08 §12。使い捨てトークンの発行 / 道具の実行 / 計測。
// 認証は JWT のみなので、route 側でさらに本体 /api/rooms/:id を引いて
// 「参加しているか」と「そのルームで開けてよいか」の両方を確認する。
app.use('/voice-chat', authenticate, createConfigAuthz({ apiUrl: config.TEALUS_API_URL, classify: classifyVoiceChatRequest }), voiceChatRoutes);

// ★ 想定外の失敗の受け口。一番最後に置く (中のパスやスタックを返さない、セキュリティチェックループ 1 回目)
app.use(errorHandler);
