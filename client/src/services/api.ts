import type {
  User, Room, RoomMember, Message, Tag, MessageTag, StampPack, Stamp, MediaItem,
  PortalLink, Webhook, DictionaryTerm, DictionaryAlias, Task, TaskSection,
} from '../types';
import type { MessageEditEntry } from '../utils/editHistory';
import { trimEventsForKeepalive } from './voiceLogPayload';

/** ★ 2026-09-26: GET /agent-api/config/tts-options の応答 */
export interface TtsOptions {
  global_provider: string;
  room_override_effective: boolean;
  default_engine: string | null;
  engines: { id: string; label: string; available: boolean }[];
  voices: Record<string, { id: string; name: string }[]>;
}

const API_BASE = '/api';

// #322: transport 層の間欠失敗（Cloudflare↔オリジン↔回線のストール）に対する client 耐性。
// GET のみ transient 失敗を限定リトライ + 全 method にタイムアウト。POST/PUT/DELETE は
// 二重送信回避のためリトライしない。
const RETRY_STATUS = new Set([408, 429, 502, 503, 504]);

/**
 * ★ #592 電波が切れたとき・時間切れのときに画面に出す文。以前はブラウザの英語
 *   (Failed to fetch / Load failed / signal is aborted without reason) がそのまま赤字で出ていた。
 *   ログイン・招待・名前の変更・転送・部屋の設定など 30 か所以上がこの通り道を通る。手本は #537 (sendRoomMessage)
 */
export const NETWORK_ERROR_MESSAGE = 'つながっていません。電波を確かめて、もう一度お試しください';
/** 会話モードの開始 (session・道具一覧) の時間切れ。MCP の冷間起動 (最悪 30 秒級) を吸収する */
export const VOICE_CHAT_START_TIMEOUT_MS = 60_000;
/** 会話モードの道具の呼び出し。サーバの MCP の待ち (30 秒) より少し長く */
export const VOICE_CHAT_TOOL_TIMEOUT_MS = 35_000;
export const TIMEOUT_ERROR_MESSAGE = '時間がかかりすぎました。電波を確かめて、もう一度お試しください';

/** つながらない (TypeError) / 時間切れ (AbortError) を日本語の案内に置き換える。それ以外はそのまま */
/**
 * ★ 改善ループ 153: 本体の手前 (中継) が返す失敗を、利用者に読める文にする。
 *   本体を再起動している間などに「非JSON応答 (status 502)」「status 502」「リクエストに失敗しました (502)」がそのまま画面に出ていた
 */
export const SERVER_BUSY_TEXT = 'サーバーにつながりにくくなっています (再起動中か、混み合っています)。少し待ってもう一度お試しください';
const GATEWAY_STATUS = new Set([502, 503, 504]);
function statusText(status: number): string {
  return GATEWAY_STATUS.has(status) ? SERVER_BUSY_TEXT : `リクエストに失敗しました (${status})`;
}

function friendlyNetworkError(err: unknown): unknown {
  if (err instanceof Error && err.name === 'AbortError') return new Error(TIMEOUT_ERROR_MESSAGE);
  if (err instanceof TypeError) return new Error(NETWORK_ERROR_MESSAGE);
  return err;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 鍵 (JWT) の中身から、誰の鍵か (id) と期限 (exp、秒) を読む。署名は確かめない (本体が確かめる。ここでは取り違えを防ぐだけ)。
 * 読めなければ null (改善ループ 48)
 */
export function tokenClaims(token: string): { id: string; exp: number } | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const p = JSON.parse(json) as { id?: unknown; exp?: unknown };
    return typeof p.id === 'string' && typeof p.exp === 'number' ? { id: p.id, exp: p.exp } : null;
  } catch {
    return null;
  }
}
const withJitter = (ms: number) => ms + Math.floor(Math.random() * 150);

type Json = Record<string, unknown>;

// --- API 応答形 (client が消費するフィールドのみ。詳細は ../types) ---
export interface AuthResponse { token: string; user: User; error?: string }
/** 削除された投稿の退避 (管理者だけ、docs/02 deleted_message_contents) */
export interface DeletedMessageEntry {
  message_id: string; content: string | null; deleted_at: string; type: string; room_id: string; created_at: string;
  room_name: string | null; sender_display_name: string; deleted_by_display_name: string | null;
}
/** 配達役の鼓動 (管理画面「AIの班」、docs/12 §7)。bridges は班ごとの状態・新着の数・その状態になった時刻 */
export interface CourierBridgeBeat { state: string; pending: number; since?: string }
export interface CourierEntry {
  user_id: string; display_name: string; last_seen: string;
  info: { bridges?: Record<string, CourierBridgeBeat>; problem?: string; started_at?: string } | null;
}
/**
 * push_active_subscriptions: 有効な通知の宛先の本数 (改善ループ 40) / push_total_subscriptions: 外れたものも含めた本数 (41)。
 * 数えられなかったら null、古い本体は返さない
 */
export interface MeResponse { user: User; push_active_subscriptions?: number | null; push_total_subscriptions?: number | null }
export interface RoomsResponse { rooms: Room[] }
export interface RoomResponse { room: Room; members: RoomMember[]; last_read_message_id?: string | null }
export interface MessagesResponse { messages: Message[]; has_more?: boolean }
export interface MessageResponse { message: Message }
export interface UsersResponse { users: User[] }
export interface OnlineUsersResponse { online: string[] }
export interface TagsResponse { tags: Tag[] }
export interface MessageTagsResponse { tags: MessageTag[] }
export interface SearchResponse { results: Message[]; total?: number; has_more?: boolean }
export interface StampPacksResponse { packs: StampPack[] }
export interface StampPackResponse { pack: StampPack; stamps: Stamp[] }
export interface MediaGalleryResponse { media: Array<MediaItem & { message_created_at?: string; sender_id?: string; sender_display_name?: string }>; has_more?: boolean; total?: number }
export interface PortalLinksResponse { links: PortalLink[] }
export interface WebhooksResponse { webhooks: Webhook[] }
export interface DictionaryAliasesResponse { aliases: DictionaryAlias[] }
export interface DictionaryTermsResponse { terms: DictionaryTerm[] }
export interface TranscriptionHistoryResponse { history: Array<{ version: number; formatted_text?: string | null; raw_text?: string | null; edited_by_name?: string | null }> }
export interface TranscriptionEditResponse { transcription: { formatted_text?: string | null; version?: number } }
export interface CcProjectsResponse { projects: Array<{ name: string; [key: string]: unknown }> }
/**
 * #354 エージェント指示の履歴。content は宛先込みの全文（表示 = 入力欄に入る文字列）。
 * #358 holes は「履歴の中で実際に変動した」数字の位置（content 上のオフセット）。
 * 変動の証拠がない数字は穴にしない（推測すると 2026年 の 2026 を壊す）。
 */
export interface PromptHistoryItem {
  message_id: string; target: string; body: string; content: string;
  holes: Array<{ start: number; end: number }>;
  created_at: string;
  /** ☆ で固定したもの (2026-11-01)。message_id は pin:<id> */
  pinned?: boolean;
}
export interface PromptHistoryResponse { items: PromptHistoryItem[]; pinned?: PromptHistoryItem[]; target_counts: Record<string, number> }
/** 宛名の候補 (音声の編集画面)。部屋で人が直した版の冒頭の呼びかけを多い順に */
export interface VoiceAddressCandidatesResponse { candidates: { text: string; count: number }[] }
export interface AgentIdentityResponse { user_id: string | null; display_name: string | null }
/** #356 配信中クライアントのビルド ID。未ビルド (dev) では null */
export interface VersionResponse { build_id: string | null }

export type UploadProgressHandler = (percent: number) => void;

class ApiClient {
  token: string | null;
  requestTimeoutMs: number;
  uploadStallMs: number;
  uploadResponseWaitMs: number;
  retryBackoffMs: number[];

  constructor() {
    this.token = localStorage.getItem('token');
    // #322 リトライ/タイムアウト設定（テストで上書き可能）
    this.requestTimeoutMs = 10000;
    // ★ 添付は大きいので全体の時間でなく「最後にバイトが動いてから」で切る (改善ループ 12 回目)
    this.uploadStallMs = 60000;
    // ★ 送り終わった後は onprogress が来ない (サーバが動画のサムネイル等を作っている)。そこは長く待つ (改善ループ 13 回目)
    this.uploadResponseWaitMs = 5 * 60000;
    this.retryBackoffMs = [300, 800]; // GET transient retry の待ち時間（length = 最大リトライ回数）
  }

  /**
   * Common file upload via XHR with progress support
   */
  _upload<T = Json>(url: string, formData: FormData, onProgress?: UploadProgressHandler): Promise<T> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);

      // ★ 改善ループ 12 回目: 電波が途中で止まると、決着しないまま「アップロード中…」で入力欄ごと固まった。
      //   バイトが uploadStallMs 動かなければ打ち切る (進むたびに数え直す)
      let stall: ReturnType<typeof setTimeout> | undefined;
      const settle = () => { if (stall) clearTimeout(stall); };
      const arm = (ms = this.uploadStallMs) => {
        settle();
        stall = setTimeout(() => { xhr.abort(); reject(new Error(TIMEOUT_ERROR_MESSAGE)); }, ms);
      };
      // ★ 送り終わったら、応答を待つ長い時間に切り替える (そこで 60 秒で切ると、サーバでは投稿ができているのに失敗に見え、二重に送られる)
      xhr.upload.onload = () => arm(this.uploadResponseWaitMs);
      xhr.upload.onprogress = (e) => {
        arm();
        if (onProgress && e.lengthComputable) {
          onProgress(Math.round((e.loaded / e.total) * 100));
        }
      };

      xhr.onload = () => {
        settle();
        // ★ #592 JSON でない応答 (プロキシの HTML の 413/502 など) でも必ず決着させる。
        //   以前は JSON.parse の例外で Promise が決着せず、送信中のまま止まった
        let data: (T & { error?: string }) | undefined;
        try {
          data = JSON.parse(xhr.responseText) as T & { error?: string };
        } catch {
          reject(new Error(`送れませんでした (応答 ${xhr.status})。もう一度お試しください`));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          reject(new Error(data.error || 'アップロードに失敗しました'));
        }
      };

      xhr.onerror = () => { settle(); reject(new Error(NETWORK_ERROR_MESSAGE)); };   // ★ #592
      xhr.send(formData);
      arm();
    });
  }

  /**
   * ★ #539 ログインしている状態で 401 (期限切れ・無効) が返ったときに呼ぶ。authStore が登録して、ログイン画面へ移す。
   *   以前は 401 を特別扱いせず、帯が出るだけで、アプリを閉じて開き直すまでログイン画面に戻らなかった。
   *   ★ api → authStore を import すると循環するので、受け手を登録してもらう形
   */
  private onUnauthorized: (() => void) | null = null;
  setOnUnauthorized(fn: (() => void) | null): void { this.onUnauthorized = fn; }
  /** socket の接続が認証で断られたときにも同じ受け手へ (services/socket.ts から) */
  notifyUnauthorized(): void { this.onUnauthorized?.(); }

  /**
   * 鍵を延ばしたときの受け手 (2026-11-12、docs/05 §5)。authStore が socket の鍵の差し替え (updateSocketToken) につなぐ
   */
  private onTokenRefreshed: ((token: string) => void) | null = null;
  setOnTokenRefreshed(fn: ((token: string) => void) | null): void { this.onTokenRefreshed = fn; }

  /**
   * 本体が残りが半分を切った鍵の応答に付ける X-Refreshed-Token を受けて、鍵を差し替える。
   * ★ ログアウトしている (鍵が無い) ときは受け取らない
   * ★ 改善ループ 48 (2026-11-13): 受け取るのは「今の鍵と同じ人で、期限が今より後」の鍵だけ。
   *   /api の GET はブラウザが保存して 304 で確かめ直し、304 では届いたヘッダーだけが差し替わるので、
   *   以前の応答に付いた古い鍵 (共用 PC では前の人の鍵) がそのまま見えることがある
   * ★ 保存場所 (localStorage) に書くのは、そこにある鍵が同じ人の古い鍵のときだけ。別のタブで入り直した別の人の鍵や、
   *   別のタブでログアウトした (空の) 保存場所は書き換えない (判断 D と同じ考え)
   */
  private takeRefreshedToken(res: { headers?: { get?: (k: string) => string | null } }): void {
    const fresh = res.headers?.get?.('X-Refreshed-Token');
    if (!fresh || !this.token || fresh === this.token) return;
    const next = tokenClaims(fresh);
    const cur = tokenClaims(this.token);
    if (!next || !cur || next.id !== cur.id || next.exp <= cur.exp) return;
    const stored = localStorage.getItem('token');
    const storedClaims = stored ? tokenClaims(stored) : null;
    const prev = this.token;
    this.token = fresh;
    // ★ 改善ループ 49: 比べるのは差し替える前の自分の鍵 (以前は代入した後の this.token と比べていて、この条件は効いていなかった)
    if (stored === prev || (storedClaims && storedClaims.id === next.id && storedClaims.exp < next.exp)) {
      localStorage.setItem('token', fresh);
    }
    this.onTokenRefreshed?.(fresh);
  }

  setToken(token: string | null): void {
    const prev = this.token;
    this.token = token;
    if (token) {
      localStorage.setItem('token', token);
    } else if (localStorage.getItem('token') === prev) {
      // ★ 自分の鍵のときだけ消す (2026-10-30 小野さん判断 D)。鍵はタブで共有なので、鍵の切れた古いタブが
      //   別のタブで入り直した新しい鍵まで消し、そちらも次の起動でログアウトされていた
      localStorage.removeItem('token');
    }
  }

  async request<T = Json>(method: string, path: string, body: unknown = null): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    const opts: RequestInit = { method, headers };
    if (body) {
      opts.body = JSON.stringify(body);
    }

    // GET のみ transient 失敗をリトライ（非冪等 method は二重送信回避で 1 回のみ実行）。
    const isGet = method === 'GET';
    const maxAttempts = isGet ? this.retryBackoffMs.length + 1 : 1;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const backoff = withJitter(this.retryBackoffMs[attempt - 1]);
        // 無言で握り潰さない: リトライ痕跡を残し、根本（transport）悪化の検知材料にする。
        console.warn(`[api] ${method} ${path} transient 失敗、リトライ ${attempt}/${maxAttempts - 1}（${Math.round(backoff)}ms 待機）: ${lastError?.message || lastError}`);
        await sleep(backoff);
      }

      // 全 method に AbortController でタイムアウトを付与（従来は無限待ちだった）。
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const res = await fetch(`${API_BASE}${path}`, { ...opts, signal: controller.signal });
        this.takeRefreshedToken(res);   // ★ 使っている間に延ばす (docs/05 §5)

        let data: (T & { error?: string }) | undefined;
        try {
          data = await res.json();
        } catch {
          // 非JSON応答（プロキシの HTML エラーページ等）。GET の transient status のみリトライ。
          if (isGet && RETRY_STATUS.has(res.status)) {
            lastError = new Error(statusText(res.status));
            continue;
          }
          throw Object.assign(new Error(res.ok ? '応答を読めませんでした。もう一度お試しください' : statusText(res.status)), { status: res.status });
        }

        if (!res.ok) {
          // ★ #539 ログイン中の 401 = 期限切れ・無効。ログイン画面での打ち間違い (/auth/login) は除く
          if (res.status === 401 && this.token && !path.startsWith('/auth/login')) this.onUnauthorized?.();
          if (isGet && RETRY_STATUS.has(res.status)) {
            lastError = new Error(data?.error || statusText(res.status));
            continue;
          }
          // ★ #600 status も載せる (403 外された・404 消された を圏外と見分ける。覚えた部屋の中身を捨てるか決める)
          throw Object.assign(new Error(data?.error || 'リクエストに失敗しました'), { status: res.status });
        }
        return data as T;
      } catch (err) {
        // ネットワーク断（TypeError）/ タイムアウト（AbortError）は GET のみ transient 扱い。
        const isTransient = (err instanceof Error && err.name === 'AbortError') || err instanceof TypeError;
        if (isGet && isTransient) {
          lastError = friendlyNetworkError(err) as Error;   // ★ #592
          continue;
        }
        throw friendlyNetworkError(err);   // ★ #592 GET 以外は 1 回で確定する
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError instanceof Error ? lastError : new Error('リクエストに失敗しました');
  }

  // Auth
  login(login_id: string, password: string) {
    return this.request<AuthResponse>('POST', '/auth/login', { login_id, password });
  }

  register(login_id: string, display_name: string, password: string) {
    return this.request<AuthResponse>('POST', '/auth/register', { login_id, display_name, password });
  }

  getMe() {
    return this.request<MeResponse>('GET', '/auth/me');
  }

  // Rooms
  getRooms() {
    return this.request<RoomsResponse>('GET', '/rooms');
  }

  getRoom(roomId: string) {
    return this.request<RoomResponse>('GET', `/rooms/${roomId}`);
  }

  createGroup(name: string, memberIds: string[]) {
    // same_name_rooms: 同じ名前のグループがほかにいくつあるか (2026-11-05 判断 2。古い本体は返さない)
    return this.request<{ room: Room; same_name_rooms?: number }>('POST', '/rooms', { name, member_ids: memberIds });
  }

  createDirect(partnerId: string) {
    return this.request<{ room: Room }>('POST', '/rooms/direct', { partner_id: partnerId });
  }

  // Messages
  getMessages(roomId: string, before: string | null = null, limit = 20, around: string | null = null) {
    let url = `/rooms/${roomId}/messages?limit=${limit}`;
    if (around) url += `&around=${around}`;
    else if (before) url += `&before=${before}`;
    return this.request<MessagesResponse>('GET', url);
  }

  // docs/19 モニター画面 (読むだけ。見せる範囲は本体が決める §4)
  getMonitorRooms() {
    return this.request<{ rooms: Array<{ id: string; name: string; type?: string }> }>('GET', '/monitor/rooms');
  }

  getMonitorRecent(limit = 80) {
    return this.request<{ messages: Message[] }>('GET', `/monitor/recent?limit=${limit}`);
  }

  getMonitorContext(messageId: string, before = 8, after = 4) {
    return this.request<{ room: { id: string; name: string }; focus_id: string; messages: Message[] }>('GET', `/monitor/context/${encodeURIComponent(messageId)}?before=${before}&after=${after}`);
  }

  // docs/19 §4.4 ② 様子のカード (数はその人の範囲の部屋だけ・管理者だけのカードは本体が決める)
  getMonitorSummary() {
    return this.request<import('../components/monitor/cardsLogic').MonitorSummary>('GET', '/monitor/summary');
  }

  /** 投稿の数の長い範囲 (docs/19 §4.5)。詳細で選んだときだけ */
  getMonitorPosts(range: import('../components/monitor/cardsLogic').LongRange) {
    return this.request<import('../components/monitor/cardsLogic').MonitorPosts>('GET', `/monitor/posts?range=${range}`);
  }

  getMonitorTerms() {
    return this.request<{ terms: Array<{ id: string; kind: string; status?: string; aliases?: string[] }>; links: Array<{ s: string; t: string }> }>('GET', '/monitor/terms');
  }

  // #511 基準より新しい投稿を古い順に (日付・引用へ飛んだあと、下へ読み足す)
  getMessagesAfter(roomId: string, after: string, limit = 20) {
    return this.request<MessagesResponse>('GET', `/rooms/${roomId}/messages?limit=${limit}&after=${after}`);
  }

  // #476 日付へ飛ぶ。tz_offset は Date.getTimezoneOffset() (日本なら -540)
  getMessageDays(roomId: string, month: string, tzOffset = new Date().getTimezoneOffset()) {
    const q = new URLSearchParams({ month, tz_offset: String(tzOffset) });
    return this.request<{ days: string[] }>('GET', `/rooms/${roomId}/messages/days?${q}`);
  }

  getFirstMessageOfDay(roomId: string, date: string, tzOffset = new Date().getTimezoneOffset()) {
    const q = new URLSearchParams({ date, tz_offset: String(tzOffset) });
    return this.request<{ message_id: string | null }>('GET', `/rooms/${roomId}/messages/first-of-day?${q}`);
  }

  forwardMedia(targetRoomId: string, sourceMessageId: string) {
    return this.request<MessageResponse>('POST', `/rooms/${targetRoomId}/media/forward`, {
      source_message_id: sourceMessageId,
    });
  }

  /**
   * #356 いま配信されているクライアントのビルド ID。
   * Service Worker の precache を通らない経路なので、SW が古い画面を出していても真実が取れる。
   */
  getVersion(): Promise<VersionResponse> {
    return this.request<VersionResponse>('GET', '/version');
  }

  /**
   * #354 このルームで自分が送った「@宛先 + 本文」形式の過去メッセージを新しい順に取得。
   * cc project 一覧は agent-server 側にあり本体 server は知らないため、宛先は client から渡す。
   */
  /** ☆ で指示を固定する / 外す (2026-11-01、docs/02 prompt_pins) */
  pinPrompt(roomId: string, content: string): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>('POST', `/rooms/${roomId}/prompts/pins`, { content });
  }

  unpinPrompt(roomId: string, content: string): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>('DELETE', `/rooms/${roomId}/prompts/pins`, { content });
  }

  /** query: 絞り込みの文字。★ 本体で全部の指示から探す (改善ループ 37。返ってきた分の中だけを絞ると古い指示が見えない) */
  getPromptHistory(roomId: string, targets: string[], limit = 30, query?: string): Promise<PromptHistoryResponse> {
    const q = new URLSearchParams({ targets: targets.join(','), limit: String(limit) });
    if (query) q.set('q', query);
    return this.request<PromptHistoryResponse>('GET', `/rooms/${roomId}/prompts/history?${q}`);
  }

  /**
   * cc-queue から登録済 project 一覧を取得 (#253)
   * mention picker の virtual user 候補に使う。
   */
  getCcProjects(): Promise<CcProjectsResponse> {
    return this._agentApi<CcProjectsResponse>('GET', '/agent/cc-projects', undefined, { fallback: { projects: [] } });
  }

  /**
   * アプリ内アシスタントの identity を取得 (#338 Phase 1)
   * 「エージェントに送る」compose ヘルパーが正しい宛先メンションを組むのに使う。失敗時は null identity。
   */
  getAgentIdentity(): Promise<AgentIdentityResponse> {
    return this._agentApi<AgentIdentityResponse>('GET', '/agent/identity', undefined, { fallback: { user_id: null, display_name: null } });
  }

  /**
   * Deep agent の処理を中断 (#250)
   */
  cancelAgent(roomId: string): Promise<Json> {
    return this._agentApi('POST', '/agent/cancel', { room_id: roomId }, { errorMessage: '中断リクエストに失敗しました' });
  }

  /**
   * TTS synthesis (personal read-aloud) — returns Blob (audio/wav)
   * Uses room's TTS model setting. Safe to call from any component.
   */
  synthesizeTts(text: string, roomId: string): Promise<Blob> {
    // ★ 長い文の合成は数十秒かかる (500 字で 33 秒の実例)。会話モードの開始と同じ 60 秒 (改善ループ 14 回目)
    return this._agentApi<Blob>('POST', '/tts/synthesize', { text, room_id: roomId }, { as: 'blob', errorMessage: '読み上げの音声を作れませんでした', timeoutMs: VOICE_CHAT_START_TIMEOUT_MS });
  }

  // === #405 Realtime 音声会話 (docs/08 §12) — agent-server /voice-chat/... proxy 経由 ===

  /** 会話を始める。★ MCP の冷間起動をここで吸収するので、数十秒かかることがある */
  createVoiceChatSession(roomId: string): Promise<{ session_id: string; client_secret: string; model: string }> {
    // ★ 開始は MCP の冷間起動を吸収するので数十秒かかることがある。ふつうの 10 秒では切らない (2026-10-23 小野さん判断)
    return this._agentApi('POST', '/voice-chat/session', { room_id: roomId }, { errorMessage: '会話を開始できませんでした', timeoutMs: VOICE_CHAT_START_TIMEOUT_MS });
  }

  /** モデルが要求した道具を、サーバ側で実行して結果をもらう (ブラウザは実行しない) */
  voiceChatToolCall(sessionId: string, callId: string, name: string, args: string): Promise<{ output: string; elapsed_ms: number; truncated?: boolean; original_bytes?: number }> {
    // ★ サーバの MCP は 30 秒まで待つ。10 秒で切ると実行は済んだのに「失敗」と伝える (改善ループ 14 回目)
    return this._agentApi('POST', '/voice-chat/tool-call', { session_id: sessionId, call_id: callId, name, arguments: args }, { timeoutMs: VOICE_CHAT_TOOL_TIMEOUT_MS });
  }

  /**
   * ★ 昇格 — 会話の「良かった 1 つ」を、いま居るルームへ残す (docs/08 §1.2.2 / R3)。
   * ★ 行き先は渡さない。session のルームが唯一の正 (サーバ側で決まる)。
   * ★★ 失敗は握りつぶさない —— 残ったと思って残っていない、を作らないため。
   */
  voiceChatPromote(sessionId: string, text: string): Promise<{ ok: boolean }> {
    return this._agentApi('POST', '/voice-chat/promote', { session_id: sessionId, text }, { errorMessage: '残せませんでした' });
  }

  /**
   * ★ そのルームで使える道具の一覧 (#418、docs/08 §12.17)。
   * ★★ MCP を起こすので数秒〜数十秒かかる。設定画面を開いた時に 1 回だけ呼ぶ。
   */
  getVoiceChatTools(roomId: string): Promise<{ tools: Array<{ name: string; description: string }>; default_denied: string[]; protected: string[] }> {
    return this._agentApi('GET', `/voice-chat/tools?room_id=${encodeURIComponent(roomId)}`, undefined, { timeoutMs: VOICE_CHAT_START_TIMEOUT_MS });   // 道具一覧も MCP を起こす
  }

  /** 計測イベントの送信 (docs/08 §12.6)。★ 失敗しても会話は止めない */
  voiceChatLog(sessionId: string, events: unknown[]): Promise<{ ok: boolean }> {
    return this._agentApi('POST', '/voice-chat/log', { session_id: sessionId, events }, { fallback: { ok: false } });
  }

  /**
   * ★★★★ 離脱中 (リロード / タブを閉じる) に計測を送る。
   *
   * ★ 通常の `fetch` は離脱で打ち切られるので届かない。★★ `keepalive: true` を使う。
   * ★★★ `navigator.sendBeacon` は **ヘッダを付けられない**ので使えない (認証が Bearer)。
   * ★★★★ 本文に 64KB の上限があるため、**古い方から捨てて末尾を守る** (`trimEventsForKeepalive`)。
   *
   * ★ 戻り値は「送ろうとしたか」だけ。**届いたかは分からない** (離脱後は結果を受け取れない)。
   */
  voiceChatLogKeepalive(sessionId: string, events: unknown[]): { sent: boolean; dropped: number } {
    if (!sessionId || !events.length) return { sent: false, dropped: 0 };
    const { events: kept, dropped } = trimEventsForKeepalive(sessionId, events);
    try {
      void fetch('/agent-api/voice-chat/log', {
        method: 'POST',
        keepalive: true,
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, events: kept }),
      }).catch(() => {});
      return { sent: true, dropped };
    } catch {
      // ★ 離脱中なので出せる場所が無い。★★ 会話の後片付けは止めない
      return { sent: false, dropped };
    }
  }

  // === Room agent settings (#156) — agent-server /config/room/:roomId/... proxy 経由 ===
  async _agentApi<T = Json>(
    method: string,
    path: string,
    body?: unknown,
    extra: { as?: 'json' | 'blob'; fallback?: T; errorMessage?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const { as = 'json', fallback, errorMessage = 'アシスタントのサーバーにつながりませんでした。少し待ってもう一度お試しください', timeoutMs = this.requestTimeoutMs } = extra;
    try {
      const opts: RequestInit & { headers: Record<string, string> } = {
        method,
        headers: { Authorization: `Bearer ${this.token}` },
      };
      if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
      // ★ 時間切れを付ける (request() と同じ長さ)。以前は無く、agent-server が応答しないと設定画面が回り続けた (改善ループ 10-13)
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await fetch(`/agent-api${path}`, { ...opts, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        if (fallback !== undefined) return fallback;
        let err = errorMessage;
        try { const j = await res.json() as { error?: string }; err = j.error || err; } catch {}
        // ★ status も載せる (#408)。**サーバが断ったのか、そもそも届かなかったのか**が
        //   呼び出し側で区別できないと、失敗の理由を後から追えない
        throw Object.assign(new Error(err), { status: res.status });
      }
      return (as === 'blob' ? await res.blob() : await res.json()) as T;
    } catch (e) {
      // fallback 指定メソッド (getCcProjects/getAgentIdentity) は失敗を silent に飲む
      if (fallback !== undefined) return fallback;
      throw friendlyNetworkError(e);   // ★ #592
    }
  }

  /** ★ 2026-09-26: 読み上げエンジン・声の選択肢 (一覧は agent-server の lib/ttsRoom.mts の 1 か所) */
  getTtsOptions() {
    return this._agentApi<TtsOptions>('GET', '/config/tts-options');
  }

  getRoomAgentSettings(roomId: string) {
    return this._agentApi('GET', `/config/room/${roomId}/settings`);
  }

  updateRoomAgentSettings(roomId: string, settings: unknown) {
    return this._agentApi('PUT', `/config/room/${roomId}/settings`, { settings });
  }

  /** ★ 変えた項目だけ重ねて保存する (2026-12-03 構造改善 6-5)。null の項目は消す。重ねた後の全体が返る */
  patchRoomAgentSettings(roomId: string, patch: Record<string, unknown>) {
    return this._agentApi<{ success: boolean; settings?: Record<string, unknown> }>('PATCH', `/config/room/${roomId}/settings`, { patch });
  }

  getRoomLightPrompt(roomId: string) {
    return this._agentApi<{ content?: string }>('GET', `/config/room/${roomId}/light-prompt`);
  }

  updateRoomLightPrompt(roomId: string, content: string) {
    return this._agentApi('PUT', `/config/room/${roomId}/light-prompt`, { content });
  }

  getRoomClaudeMd(roomId: string) {
    return this._agentApi<{ content?: string }>('GET', `/config/room/${roomId}/claude-md`);
  }

  updateRoomClaudeMd(roomId: string, content: string) {
    return this._agentApi('PUT', `/config/room/${roomId}/claude-md`, { content });
  }

  // Media (single file or array of files)
  uploadMedia(roomId: string, files: File | File[], onProgress?: UploadProgressHandler) {
    const formData = new FormData();
    const fileArray = Array.isArray(files) ? files : [files];
    for (const file of fileArray) {
      formData.append('files', file);
    }
    return this._upload<{ messages?: Message[]; message?: Message }>(`${API_BASE}/rooms/${roomId}/media`, formData, onProgress);
  }

  // Read
  markRead(roomId: string, messageIds: string[]) {
    return this.request('POST', `/rooms/${roomId}/read`, { message_ids: messageIds });
  }

  // Users
  getUsers() {
    return this.request<UsersResponse>('GET', '/users');
  }

  getOnlineUsers() {
    return this.request<OnlineUsersResponse>('GET', '/users/online');
  }

  // Push
  subscribePush(subscription: unknown) {
    return this.request('POST', '/push/subscribe', subscription);
  }

  unsubscribePush(endpoint: string) {
    return this.request('DELETE', '/push/subscribe', { endpoint });
  }

  // Room edit
  updateRoom(roomId: string, data: Partial<Room>) {
    return this.request<{ room: Room }>('PUT', `/rooms/${roomId}`, data);
  }

  /** #607 通行証つきの入口 URL (docs/11 §5.2)。出せないときは投げる */
  getAppPass(roomId: string, index: number, url: string) {
    return this.request<{ url: string }>('POST', `/rooms/${roomId}/app-pass`, { index, url });
  }

  /** #463 自分の分だけ、このルームの通知を鳴らす / 鳴らさない */
  setRoomNotification(roomId: string, muted: boolean) {
    return this.request<{ push_muted: boolean }>('PUT', `/rooms/${roomId}/notification`, { muted });
  }

  /** #655 自分の一覧からだけ隠す / 戻す。隠した後に新しい投稿が来ると、一覧 (GET /rooms) が自動で is_hidden=false を返す */
  setRoomHidden(roomId: string, hidden: boolean) {
    return this.request<{ is_hidden: boolean }>('PUT', `/rooms/${roomId}/hidden`, { hidden });
  }

  uploadRoomIcon(roomId: string, file: File) {
    const formData = new FormData();
    formData.append('icon', file);
    return this._upload<{ room?: Room; icon_url?: string }>(`${API_BASE}/rooms/${roomId}/icon`, formData);
  }

  // Search
  search(q: string, { roomId, tagId, tagNames, isDone, sort, offset = 0 }: {
    roomId?: string; tagId?: string; tagNames?: string[];
    isDone?: string | boolean; sort?: string; offset?: number;
  } = {}) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (roomId) params.set('room_id', roomId);
    if (tagId) params.set('tag_id', tagId);
    if (tagNames && tagNames.length > 0) params.set('tag_names', tagNames.join(','));
    if (isDone !== undefined && isDone !== '') params.set('is_done', String(isDone));
    if (sort) params.set('sort', sort);
    params.set('offset', String(offset));
    return this.request<SearchResponse>('GET', `/search?${params}`);
  }

  // Reactions
  toggleReaction(roomId: string, messageId: string, emoji: string) {
    return this.request('POST', `/rooms/${roomId}/messages/${messageId}/reactions`, { emoji });
  }

  // Messages
  deleteMessage(roomId: string, messageId: string) {
    return this.request('DELETE', `/rooms/${roomId}/messages/${messageId}`);
  }

  // Members
  addMember(roomId: string, userId: string) {
    return this.request('POST', `/rooms/${roomId}/members`, { user_id: userId });
  }

  leaveRoom(roomId: string) {
    return this.request('DELETE', `/rooms/${roomId}/members/me`);
  }

  /** #485-2 グループを削除 (作った本人・自分しかいないときだけ。サーバーが最終判定) */
  deleteRoom(roomId: string) {
    return this.request('DELETE', `/rooms/${roomId}`);
  }

  kickMember(roomId: string, userId: string) {
    return this.request('DELETE', `/rooms/${roomId}/members/${userId}`);
  }

  changeMemberRole(roomId: string, userId: string, role: string) {
    return this.request('PUT', `/rooms/${roomId}/members/${userId}/role`, { role });
  }

  // Voice
  uploadVoice(roomId: string, blob: Blob, onProgress?: UploadProgressHandler, replyTo?: string | null) {
    const ext = blob.type.includes('mp4') ? 'mp4' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    const formData = new FormData();
    if (replyTo) formData.append('reply_to', replyTo);
    formData.append('voice', blob, `voice.${ext}`);
    return this._upload<MessageResponse>(`${API_BASE}/rooms/${roomId}/voice`, formData, onProgress);
  }

  // Transcription
  editTranscription(messageId: string, text: string) {
    return this.request<TranscriptionEditResponse>('PUT', `/messages/${messageId}/transcription`, { text });
  }

  getVoiceAddressCandidates(roomId: string) {
    return this.request<VoiceAddressCandidatesResponse>('GET', `/rooms/${roomId}/voice-address-candidates`);
  }

  getTranscriptionHistory(messageId: string) {
    return this.request<TranscriptionHistoryResponse>('GET', `/messages/${messageId}/transcription/history`);
  }

  // #216: voice transcription 再実行 (新 version で Whisper + AI 整形を再実行)
  retranscribeVoiceMessage(messageId: string) {
    return this.request('POST', `/messages/${messageId}/transcription/retranscribe`);
  }

  // Profile
  updateProfile(data: Partial<User>) {
    return this.request<MeResponse>('PUT', '/auth/profile', data);
  }

  uploadAvatar(file: File) {
    const formData = new FormData();
    formData.append('avatar', file);
    return this._upload<{ user?: User; avatar_url?: string }>(`${API_BASE}/auth/avatar`, formData);
  }

  changePassword(current_password: string, new_password: string) {
    return this.request('PUT', '/auth/password', { current_password, new_password });
  }

  // Tags
  getRoomTags(roomId: string) {
    return this.request<TagsResponse>('GET', `/rooms/${roomId}/tags`);
  }

  suggestTags(roomId: string, query: string) {
    return this.request<TagsResponse>('GET', `/rooms/${roomId}/tags/suggest?q=${encodeURIComponent(query)}`);
  }

  createTag(roomId: string, name: string, is_todo = false) {
    return this.request<{ tag: Tag }>('POST', `/rooms/${roomId}/tags`, { name, is_todo });
  }

  // ルームからタグを削除（付与済みメッセージからも FK カスケードで外れる）
  deleteRoomTag(roomId: string, tagId: string) {
    return this.request('DELETE', `/rooms/${roomId}/tags/${tagId}`);
  }

  getMessageTags(messageId: string) {
    return this.request<MessageTagsResponse>('GET', `/messages/${messageId}/tags`);
  }

  addMessageTag(messageId: string, { tag_id, name }: { tag_id?: string; name?: string }) {
    return this.request<{ tag: MessageTag }>('POST', `/messages/${messageId}/tags`, tag_id ? { tag_id } : { name });
  }

  removeMessageTag(messageId: string, tagId: string) {
    return this.request('DELETE', `/messages/${messageId}/tags/${tagId}`);
  }

  updateMessageTag(messageId: string, tagId: string, data: { is_done?: boolean; priority?: number | null }) {
    return this.request('PATCH', `/messages/${messageId}/tags/${tagId}`, data);
  }

  getTodoTags(roomId: string) {
    return this.request<TagsResponse>('GET', `/rooms/${roomId}/tags/todo`);
  }

  getAllTags(limit = 30) {
    return this.request<TagsResponse>('GET', `/tags/all?limit=${limit}`);
  }

  // Stamps
  getStampPacks() {
    return this.request<StampPacksResponse>('GET', '/stamps/packs');
  }

  getStampPack(packId: string) {
    return this.request<StampPackResponse>('GET', `/stamps/packs/${packId}`);
  }

  generateStampPack(prompt: string, name: string, roomId?: string | null, labels?: string[]) {
    return this.request('POST', '/stamps/generate', { prompt, name, room_id: roomId, labels });
  }

  deleteStampPack(packId: string) {
    return this.request('DELETE', `/stamps/packs/${packId}`);
  }

  renameStampPack(packId: string, name: string) {
    return this.request('PUT', `/stamps/packs/${packId}`, { name });
  }

  deleteStamp(stampId: string) {
    return this.request('DELETE', `/stamps/${stampId}`);
  }

  // Media Gallery
  getMediaGallery(roomId: string, { tag, category, offset = 0, limit = 30 }: {
    tag?: string; category?: string; offset?: number; limit?: number;
  } = {}) {
    let url = `/rooms/${roomId}/media/gallery?offset=${offset}&limit=${limit}`;
    if (tag) url += `&tag=${tag}`;
    if (category) url += `&category=${category}`;
    return this.request<MediaGalleryResponse>('GET', url);
  }

  // Home
  getPortalLinks() {
    return this.request<PortalLinksResponse>('GET', '/rooms/portal-links');
  }

  /** ブラウザから「Tealus でログイン」の戻り先 (札つき)。docs/11 §5.5。出せないときは投げる */
  getAppLogin(aud: string, state: string) {
    return this.request<{ url: string }>('POST', '/sso/app-login', { aud, state });
  }

  /** コマンドのログイン (docs/11 §5.6)。127.0.0.1 の戻り先 URL (合札つき) を返す */
  getCliLogin(port: number, state: string, challenge: string) {
    return this.request<{ url: string }>('POST', '/sso/cli-login', { port, state, challenge });
  }

  /** #607 ホーム画面のタブの通行証つき入口 URL (docs/11 §5.4)。出せないときは投げる */
  getPortalAppPass(linkId: string) {
    return this.request<{ url: string }>('POST', `/rooms/portal-links/${linkId}/app-pass`, {});
  }

  // Message publish
  togglePublish(roomId: string, messageId: string, isPublished: boolean) {
    return this.request('PATCH', `/rooms/${roomId}/messages/${messageId}/publish`, { is_published: isPublished });
  }

  // Message edit
  editMessage(roomId: string, messageId: string, content: string) {
    return this.request<MessageResponse>('PUT', `/rooms/${roomId}/messages/${messageId}`, { content });
  }

  getMessageEdits(roomId: string, messageId: string) {
    // 形は utils/editHistory の MessageEditEntry (本体は version・content・created_at・edited_by_name。edited_at は無い。改善ループ 119)
    return this.request<{ edits: MessageEditEntry[] }>('GET', `/rooms/${roomId}/messages/${messageId}/edits`);
  }

  getAnnouncements(limit = 20) {
    return this.request<MessagesResponse>('GET', `/rooms/announcements?limit=${limit}`);
  }

  // Admin
  getAdminUsers() {
    return this.request<UsersResponse>('GET', '/admin/users');
  }

  createAdminUser(data: Partial<User> & { password?: string }) {
    return this.request<{ user: User }>('POST', '/admin/users', data);
  }

  updateAdminUser(id: string, data: Partial<User> & { password?: string }) {
    return this.request<{ user: User }>('PUT', `/admin/users/${id}`, data);
  }

  updateAdminUserStatus(id: string, is_active: boolean) {
    return this.request('PATCH', `/admin/users/${id}/status`, { is_active });
  }

  // Access log (admin) — 最終投稿/最終閲覧の集計 (users サマリ + user×room matrix)
  getAdminAccessLog() {
    return this.request<{
      users: Array<User & { last_post_at?: string | null; last_view_at?: string | null }>;
      matrix: Array<{ user_id: string; room_id: string; room_name: string; last_post_at?: string | null; last_view_at?: string | null }>;
    }>('GET', '/admin/access-log');
  }

  // 削除された投稿 (admin、2026-10-30 利用者判断 3)
  // タスク一覧 (docs/16、#661)。status は 省略 = 残り (済みでないもの。区分が保留のものも) / open / done / held (区分が保留の残り) / all
  listTasks(opts: { status?: string; roomId?: string } = {}) {
    const qs = new URLSearchParams();
    if (opts.status) qs.set('status', opts.status);
    if (opts.roomId) qs.set('room_id', opts.roomId);
    const q = qs.toString();
    return this.request<{ tasks: Task[] }>('GET', `/tasks${q ? `?${q}` : ''}`);
  }

  // 共有されたもの (docs/16 §7.1): 自分が入っている部屋の、他人が共有したタスク (見るだけ)
  listSharedTasks() {
    return this.request<{ tasks: Task[] }>('GET', '/tasks/shared');
  }

  addTask(fields: { title: string; note?: string; section?: TaskSection; room_id?: string | null; due_date?: string | null }) {
    return this.request<{ task: Task }>('POST', '/tasks', fields);
  }

  updateTask(id: string, fields: Partial<Pick<Task, 'title' | 'note' | 'section' | 'status' | 'room_id' | 'source_message_ids' | 'sort_order' | 'ai_suggests_done' | 'due_date' | 'shared'>>) {
    return this.request<{ task: Task }>('PATCH', `/tasks/${id}`, fields);
  }

  // 消す (docs/16 §4.1)。画面の「直す」の中の「消す」から (12-05 小野さん判断。12-04 に「使っていない口」として外していた)
  deleteTask(id: string) {
    return this.request<unknown>('DELETE', `/tasks/${id}`);
  }

  getAdminDeletedMessages() {
    return this.request<{ messages: DeletedMessageEntry[] }>('GET', '/admin/deleted-messages');
  }

  // AIの班 (admin、2026-11-20 利用者判断)
  getAdminCourier() {
    return this.request<{ couriers: CourierEntry[] }>('GET', '/admin/courier');
  }

  restoreAdminDeletedMessage(messageId: string) {
    return this.request<{ success: boolean }>('POST', `/admin/deleted-messages/${messageId}/restore`);
  }

  // Portal Links (admin)
  getAdminPortalLinks() {
    return this.request<PortalLinksResponse>('GET', '/admin/portal-links');
  }

  createPortalLink(data: Partial<PortalLink>) {
    return this.request<{ link: PortalLink }>('POST', '/admin/portal-links', data);
  }

  updatePortalLink(id: string, data: Partial<PortalLink>) {
    return this.request<{ link: PortalLink }>('PUT', `/admin/portal-links/${id}`, data);
  }

  deletePortalLink(id: string) {
    return this.request('DELETE', `/admin/portal-links/${id}`);
  }

  // Webhooks
  getWebhooks() {
    return this.request<WebhooksResponse>('GET', '/admin/webhooks');
  }

  createWebhook(data: Partial<Webhook>) {
    return this.request<{ webhook: Webhook }>('POST', '/admin/webhooks', data);
  }

  updateWebhook(id: string, data: Partial<Webhook>) {
    return this.request<{ webhook: Webhook }>('PUT', `/admin/webhooks/${id}`, data);
  }

  deleteWebhook(id: string) {
    return this.request('DELETE', `/admin/webhooks/${id}`);
  }

  testWebhook(id: string) {
    return this.request('POST', `/admin/webhooks/${id}/test`);
  }

  // Dictionary cultivation (辞書育成, admin)
  getDictionaryAliases(scope = 'auto', search = '') {
    const q = new URLSearchParams({ scope });
    if (search) q.set('search', search);
    return this.request<DictionaryAliasesResponse>('GET', `/admin/dictionary/aliases?${q.toString()}`);
  }

  approveDictionaryAlias(id: string) {
    return this.request('POST', `/admin/dictionary/aliases/${id}/approve`);
  }

  rejectDictionaryAlias(id: string) {
    return this.request('POST', `/admin/dictionary/aliases/${id}/reject`);
  }

  addDictionaryAlias(term: string, alias: string, reading = '') {
    return this.request('POST', '/admin/dictionary/aliases', { term, alias, ...(reading ? { reading } : {}) });
  }

  getDictionaryTerms(search = '') {
    const q = search ? `?search=${encodeURIComponent(search)}` : '';
    return this.request<DictionaryTermsResponse>('GET', `/admin/dictionary/terms${q}`);
  }

  updateDictionaryTerm(id: string, fields: Partial<DictionaryTerm>) {
    return this.request<{ term: DictionaryTerm }>('PATCH', `/admin/dictionary/terms/${id}`, fields);
  }

  // 語の取り消し / 取り消しの解除 (#375)。rejected は用語リスト(音声認識の語彙)から外れる
  rejectDictionaryTerm(id: string) {
    return this.request<{ term: DictionaryTerm }>('POST', `/admin/dictionary/terms/${id}/reject`);
  }

  restoreDictionaryTerm(id: string) {
    return this.request<{ term: DictionaryTerm }>('POST', `/admin/dictionary/terms/${id}/restore`);
  }

  createDictionaryTerm(fields: Partial<DictionaryTerm>) {
    return this.request<{ term: DictionaryTerm }>('POST', '/admin/dictionary/terms', fields);
  }
}

export const api = new ApiClient();
