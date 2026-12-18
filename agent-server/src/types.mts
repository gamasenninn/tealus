/**
 * agent-server 共有型 (#330 TS 移行で導入)
 * server の webhook payload に対応する。消費するフィールドのみ載せる。
 */

export interface WebhookSender {
  id?: string;
  display_name?: string;
  /** #491 本体が webhook を送る入口で載せる (admin / user / guest)。古い本体からは来ない */
  role?: string;
}

export interface WebhookMessage {
  id?: string;
  type?: string;
  content?: string | null;
  created_at?: string;
  reply_to?: string | null;
  reply_to_message?: {
    content?: string | null;
    sender_display_name?: string;
  } | null;
  sender?: WebhookSender;
  transcription?: WebhookTranscription | null;
  /** media 系 message の添付 (media/messageAdapter が消費)。★ 形は本体の services/webhookMessage.mts と同じ (copiesAcrossPackages が突き合わせる)。
   *  置き場の道 (file_path) は本体が載せない (中身は bot の口で取りに行く。構造レビュー 1 回目の 6) */
  media?: Array<{ file_name: string | null; mime_type: string | null; file_size: number | null }>;
  /** message.updated イベント: 編集前の本文 (#338 Phase 2 編集トリガーが消費) */
  previous_content?: string | null;
  /** message.updated イベント: 編集者 */
  edited_by?: { id?: string; display_name?: string };
}

export interface WebhookRoom {
  id: string;
  name?: string | null;
  member_count?: number;
  /** ★ 12-18 LH「外に出さない」の札 (本体の webhook が載せる、docs/18 §4.9)。true なら手元の AI だけが答える */
  ai_local_only?: boolean;
}

export interface WebhookTranscription {
  formatted_text?: string | null;
  raw_text?: string | null;
  status?: string;
}

export interface WebhookPayload {
  event?: string;
  message?: WebhookMessage;
  room?: WebhookRoom;
  transcription?: WebhookTranscription;
  member?: { id?: string; user_id?: string };
  reaction?: { emoji?: string };
}

/** dispatch() の引数 */
export interface DispatchParams {
  message: WebhookMessage;
  room: WebhookRoom;
  agentId: string | null;
  agentName: string | null;
}
