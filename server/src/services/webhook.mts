/**
 * Webhook Dispatcher
 * イベント発生時に登録済みWebhookへHTTP POSTで通知する
 */
import crypto from 'node:crypto';
import { runAsSystem } from '../db/userContext.mts';
import { pool } from '../db/pool.mts';
import { directRoomLabel } from './directRoomLabel.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

/** 送信先 Webhook (webhooksテーブルの行のうち送信に使うフィールド) */
interface WebhookTarget {
  url: string;
  secret?: string | null;
}

/** webhooksテーブルの行 */
interface WebhookRow extends WebhookTarget {
  id: string;
  events: string[];
  room_id: string | null;
  is_active: boolean;
}

/** 送信結果 */
interface DispatchResult {
  ok: boolean;
  status: number;
  attempts: number;
  error?: string;
}

/** fireWebhooks に渡すペイロード (room はルーム情報で補完される) */
export interface WebhookPayload {
  room?: {
    name?: string | null;
    type?: string;
    member_count?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * HMAC-SHA256署名を生成する
 * @param secret - シークレットキー
 * @param body - ペイロード文字列
 * @returns 16進数の署名
 */
export function generateSignature(secret: string, body: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * 単一のWebhookにペイロードを送信する（テスト送信用、リトライなし）
 * @param webhook - webhooksテーブルの行
 * @param body - JSON文字列のペイロード
 */
export async function dispatchWebhook(webhook: WebhookTarget, body: string): Promise<{ ok: boolean; status: number }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Tealus-Webhook/1.0',
  };

  if (webhook.secret) {
    headers['X-Tealus-Signature'] = `sha256=${generateSignature(webhook.secret, body)}`;
  }

  const response = await fetch(webhook.url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(10000),
  });

  return { ok: response.ok, status: response.status };
}

/**
 * リトライ付きWebhook送信
 * 5xx/ネットワークエラー時は指数バックオフでリトライ
 * 4xxはクライアントエラーなのでリトライしない
 *
 * @param webhook - webhooksテーブルの行
 * @param body - JSON文字列のペイロード
 * @param opts - オプション
 * @param opts.maxRetries - 最大試行回数（デフォルト3）
 * @param opts.baseDelay - 基本遅延ms（デフォルト5000）
 */
export async function dispatchWithRetry(webhook: WebhookTarget, body: string, opts: { maxRetries?: number; baseDelay?: number } = {}): Promise<DispatchResult> {
  const maxRetries = opts.maxRetries || 3;
  const baseDelay = opts.baseDelay || 5000;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Tealus-Webhook/1.0',
  };

  if (webhook.secret) {
    headers['X-Tealus-Signature'] = `sha256=${generateSignature(webhook.secret, body)}`;
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(webhook.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(10000),
      });

      if (response.ok) {
        return { ok: true, status: response.status, attempts: attempt };
      }

      // 4xx はクライアントエラー → リトライしない
      if (response.status >= 400 && response.status < 500) {
        return { ok: false, status: response.status, attempts: attempt };
      }

      // 5xx はリトライ対象
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(3, attempt - 1); // 5s → 15s (3 回なので 45s の待ちは来ない。1 回 10 秒で打ち切り = 最長約 50 秒)
        await new Promise(resolve => setTimeout(resolve, delay));
      } else {
        return { ok: false, status: response.status, attempts: attempt };
      }
    } catch (err) {
      // ネットワークエラー → リトライ
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(3, attempt - 1);
        await new Promise(resolve => setTimeout(resolve, delay));
      } else {
        return { ok: false, status: 0, attempts: attempt, error: errorText(err) };
      }
    }
  }

  // 到達不能: maxRetries >= 1 のため最終試行で必ず return する (型のための保険)
  throw new Error('dispatchWithRetry: unreachable');
}

/**
 * イベントに対応する全Webhookにペイロードを送信する
 * @param eventType - イベント種別（例: 'message.created'）
 * @param roomId - ルームID（ルーム限定Webhook用）
 * @param payload - ペイロードオブジェクト
 */
/**
 * 届かなかったときに呼ぶもの (AI に届かなかった便への 1 行、aiUnreachableNotice)。app.mts が起動時に差し込む。
 * ★ ここで直接 import すると webhook → 知らせ → systemMessage → postEffects → webhook の輪になり、
 *   読み込みの順番しだいで初期化前の値を読む (2026-10-30 の CI で voicePostCommitFailure が落ちた)
 */
type WebhookFailureHandler = (eventType: string, roomId: string | null, payload: WebhookPayload, url: string) => void;
let onUndelivered: WebhookFailureHandler | null = null;
export function setWebhookUndeliveredHandler(fn: WebhookFailureHandler | null): void { onUndelivered = fn; }

async function fireWebhooks__inner(eventType: string, roomId: string | null, payload: WebhookPayload): Promise<void> {
  try {
    const result = await pool.query<WebhookRow>(
      `SELECT * FROM webhooks
       WHERE is_active = true
       AND $1 = ANY(events)
       AND (room_id IS NULL OR room_id = $2)`,
      [eventType, roomId]
    );

    if (result.rows.length === 0) return;

    // ルーム情報を取得してペイロードに追加
    if (roomId && payload.room) {
      if (!payload.room.name || !payload.room.member_count) {
        const roomResult = await pool.query<{ name: string | null; type: string; member_count: number }>(
          `SELECT r.name, r.type, (SELECT COUNT(*)::int FROM room_members WHERE room_id = r.id) as member_count
           FROM rooms r WHERE r.id = $1`,
          [roomId]
        );
        if (roomResult.rows.length > 0) {
          payload.room.name = payload.room.name || roomResult.rows[0].name;
          payload.room.member_count = roomResult.rows[0].member_count;
          payload.room.type = roomResult.rows[0].type;
        }
      }
      // ★ 12-18 LH「外に出さない」の札 (docs/18 §4.9)。受け手はこの部屋を手元の AI で答え、外の AI には渡さない。
      //   to_jsonb で読むのは、列が無い (migration 058 の前) ときに SQL を落とさず null にするため
      const flag = await pool.query<{ ai_local_only: boolean | null }>(
        `SELECT (to_jsonb(r) ->> 'ai_local_only')::boolean AS ai_local_only FROM rooms r WHERE r.id = $1`,
        [roomId]
      );
      payload.room.ai_local_only = flag.rows[0]?.ai_local_only === true;
      // DM ルームの場合、メンバー名をルーム名として設定
      if (!payload.room.name && payload.room.type === 'direct') {
        const label = await directRoomLabel(roomId);   // 「A ↔ B」(ccIntake と同じものを使う)
        if (label) payload.room.name = label;
      }
    }

    // ★ #491 送り主の権限を載せる (受け手が権限で振る舞いを変えられるように)。
    //   送り主の形を作る所は 10 か所あるので、1 つずつ足さずにこの入口で 1 回だけ引く
    const sender = (payload.message as { sender?: { id?: string; role?: string } } | undefined)?.sender;
    if (sender?.id && !sender.role) {
      const roleResult = await pool.query<{ role: string }>('SELECT role FROM users WHERE id = $1', [sender.id]);
      if (roleResult.rows.length > 0) sender.role = roleResult.rows[0].role;
    }

    const body = JSON.stringify({
      event: eventType,
      timestamp: new Date().toISOString(),
      ...payload,
    });

    for (const webhook of result.rows) {
      dispatchWithRetry(webhook, body).then(result => {
        if (!result.ok) {
          logger.error(`Webhook failed: ${webhook.url} (status: ${result.status}, attempts: ${result.attempts})`);
          // ★ AI に宛てた便なら部屋に 1 行返す (2026-10-30 小野さん判断 C)。4xx (断られた) は届いているので出さない
          if (result.status === 0 || result.status >= 500) onUndelivered?.(eventType, roomId, payload, webhook.url);
        } else if (result.attempts > 1) {
          logger.info(`Webhook succeeded after retry: ${webhook.url} (attempts: ${result.attempts})`);
        } else {
          // ★ 改善ループ 149: 1 回で届いたときも跡を残す (debug)。「AI が起きない」とき、本体が送ったのかを記録で分けられなかった
          // どの投稿の知らせかも書く (改善ループ 152。時刻で突き合わせるしかなかった)
          logger.debug(`Webhook delivered: ${webhook.url} event=${eventType} status=${result.status} msg=${(payload as { message?: { id?: string } }).message?.id ?? '-'}`);
        }
      }).catch(err => {
        logger.error(`Webhook dispatch error: ${webhook.url}`, errorText(err));
      });
    }
  } catch (err) {
    logger.error('fireWebhooks error:', err);
  }
}

// ─── #673 RLS (docs/17 §3.4): 他人の行を読む・書く知らせは、人のいない仕事の口座で流す ───
export function fireWebhooks(...args: Parameters<typeof fireWebhooks__inner>): ReturnType<typeof fireWebhooks__inner> { return runAsSystem(() => fireWebhooks__inner(...args)); }
