import { io, Socket } from 'socket.io-client';
import { useCapabilityStore } from '../stores/capabilityStore';
import { useRoomStore, fetchRoomsFromEvent } from '../stores/roomStore';
import { applyUserUpdated } from './userProfileSync';
import { api } from './api';
import { BUILD_ID } from '../utils/buildVersion';
import { applyActiveDevice, setActiveDevices, startActiveDeviceReporting } from './activeDevice';

/** #539 本体の socket の認証で断られたときの文言 (server/src/socket/index.mts の next(new Error(...)) と同じ) */
const SOCKET_AUTH_ERRORS = new Set(['認証トークンがありません', 'ユーザーが見つかりません', 'トークンが無効です']);

/** 本体に断られた socket を自分でつなぎ直すまでの待ち。断られ続けたら倍にしていく (DB の障害中に全端末が 5 秒ごとに叩かない) */
const SOCKET_RETRY_MS = 5000;
const SOCKET_RETRY_MAX_MS = 60_000;

let socket: Socket | null = null;
/** いまの socket が一度でもつながったか (切れている最中に開いた部屋が、つながったとき取り直すかを決める) */
let everConnected = false;
/** いまの socket を張った鍵 (鍵ごとに 1 本、2026-10-29) */
let socketToken: string | null = null;
/** 触ったら「いまの端末」を知らせる受け口 (画面に 1 つ) */
let stopDeviceReporting: (() => void) | null = null;

/**
 * #505 部屋に「誰が何人入っているか」を数える (一覧 RoomList と部屋の画面 useSocketSync が同じ socket を使う)。
 * ★ socket.io の部屋への出入りは socket 単位で数えない。部屋の画面が離れるときに room:leave を直接送ると、
 *   一覧ごとその部屋から抜け、読み込み直すまで新着 (音・未読・最後の投稿) が届かなかった (#237 から)。
 *   → 出入りは joinRoom / leaveRoom を通し、最後の 1 つが抜けたときだけ room:leave を送る。
 * ★ つなぎ直したときの入り直し (connect) は数えずに直接 room:join を送る (数は接続をまたいで持ち越す)。
 */
const roomRefs = new Map<string, number>();

export function joinRoom(roomId: string): void {
  roomRefs.set(roomId, (roomRefs.get(roomId) ?? 0) + 1);
  socket?.emit('room:join', roomId);   // ★ 毎回送る (入っていなかったときにも確実に入る。サーバー側は何度入っても同じ)
}

export function leaveRoom(roomId: string): void {
  const n = roomRefs.get(roomId) ?? 0;
  if (n <= 0) return;
  if (n > 1) { roomRefs.set(roomId, n - 1); return; }
  roomRefs.delete(roomId);
  socket?.emit('room:leave', roomId);
}

/** 部屋ごとの「いまの端末」を本体へ知らせる (docs/07 §3.4。12-12 フォーム 4 番 A) */
export function reportDeviceActive(deviceId: string, roomId: string): void {
  socket?.emit('device:active', { device_id: deviceId, room_id: roomId });
}

/** 部屋を離れた端末が手放す (自分がいまの端末のときだけ呼ばれる) */
export function reportDeviceRelease(deviceId: string, roomId: string): void {
  socket?.emit('device:release', { device_id: deviceId, room_id: roomId });
}

export function connectSocket(token: string): Socket {
  // ★ 同じ鍵なら、つなぎかけ (未接続) でも使い回す (2026-10-29 改善ループ 20 回目)。以前は接続済みのときだけ使い回し、
  //   再試行が重なると io() を作り直して 1 本目が窓口から外れたまま残った (ログアウトでも切れない)
  if (socket && socketToken === token) return socket;
  // ★ 鍵が違えば前の socket を切る (ログアウトせずに /login から別の人が入ると、前の人の鍵の socket が使い回されていた)
  if (socket) { socket.disconnect(); roomRefs.clear(); }
  socketToken = token;
  everConnected = false;
  socket = io('/', {
    // ★ つなぎ直すたびに最新の鍵を渡す (2026-11-12、docs/05 §5)。以前は io() に渡した鍵を持ち続け、
    //   鍵を延ばしても、つなぎ直したときに古い (切れた) 鍵で断られた。差し替えは updateSocketToken
    // build: この窓の画面の版 (改善ループ 155)。本体が接続の記録に残すだけ (開きっぱなしの古い版の窓を記録から見つけるため)
    auth: (cb) => cb({ token: socketToken, build: BUILD_ID }),
    transports: ['websocket', 'polling'],
  });

  const s0 = socket;
  let retryMs = SOCKET_RETRY_MS;
  s0.on('connect', () => { retryMs = SOCKET_RETRY_MS; everConnected = true; });
  s0.on('connect_error', (err) => {
    console.error('Socket connection error:', err.message);
    // ★ #539 認証で断られた (期限切れ・無効) なら、認証が切れたと知らせてログイン画面へ。
    //   以前は console に出すだけで、切れたトークンのまま再試行を続けた。文言は server/src/socket/index.mts と同じ
    if (SOCKET_AUTH_ERRORS.has(err.message)) { api.notifyUnauthorized(); return; }
    // ★ 本体のミドルウェアに断られた (DB の一時的な失敗など) socket は、socket.io が自動で再接続しない (active が false)。
    //   放っておくとログインしたまま新着が届かず、読み込み直すまで戻らない (2026-10-30 改善ループ 26 回目)。少し待って自分でつなぐ
    if (!s0.active) {
      setTimeout(() => { if (socket === s0 && !s0.connected) s0.connect(); }, retryMs);
      retryMs = Math.min(retryMs * 2, SOCKET_RETRY_MAX_MS);
    }
  });

  // server の capabilityWatcher が状態変化時に emit する。
  // rtc-server の up/down に応じて UI が動的に追従する。
  socket.on('capability:changed', (data: { realtime_voice_available?: boolean } | null) => {
    if (data && typeof data.realtime_voice_available === 'boolean') {
      useCapabilityStore.getState().setRealtimeVoice(data.realtime_voice_available);
    }
  });

  // #486 自分が部屋に入った (作った・招かれた・1 対 1 を始められた)。読み込み直すまで出なかった。
  // ★ ここで受ける: 一覧の部品 (RoomList) は部屋が 0 件だと受信を登録せず、トークを開いている間は外れている
  const s = socket;
  s.on('room:added', (data: { room_id?: unknown } | null) => {
    if (!data || typeof data.room_id !== 'string') return;
    s.emit('room:join', data.room_id);
    void fetchRoomsFromEvent();
  });

  // ★ #533 自分が部屋から外れた (自分で退会・外された)。以前は本人に何も届かず、読み込み直すまで部屋が残った。
  //   一覧を取り直し、開いている部屋の画面へ知らせる (useRoomRemovedRedirect が受けてトーク一覧へ戻る)
  s.on('room:removed', (data: { room_id?: unknown } | null) => {
    if (!data || typeof data.room_id !== 'string') return;
    void fetchRoomsFromEvent();   // ★ 改善ループ 42: パネルが多いと 1 つの知らせで全パネルが取りに行っていた
    window.dispatchEvent(new CustomEvent('tealus:room-removed', { detail: { room_id: data.room_id } }));
  });

  // ★ #534 同じ部屋の人 (や自分の別の端末) が表示名・アイコンを変えた。読み込み直さずに名前を差し替える
  s.on('user:updated', (data: unknown) => applyUserUpdated(data));

  // 2026-12-10 自動の読み上げは最後に触った端末だけ (小野さん判断 B、docs/07 §3.4)。★ 12-12 から部屋ごと (フォーム 4 番 A)
  // 本体が部屋ごとの「いまの端末」を配る。つないだときは一覧 (rooms)、そのあとは 1 部屋ずつ (room_id。null = 手放された)
  s.on('device:active', (data: { device_id?: unknown; room_id?: unknown; rooms?: unknown } | null) => {
    if (!data) return;
    if (data.rooms && typeof data.rooms === 'object') { setActiveDevices(data.rooms as Record<string, unknown>); return; }
    // ★ 改善ループ 163: 同じ端末の別のタブが手放したら、まだ開いて見えている窓が取り直す
    if (typeof data.room_id === 'string') applyActiveDevice(data.room_id, typeof data.device_id === 'string' ? data.device_id : null, reportDeviceActive);
  });
  // 触ったら、開いている部屋について知らせる (画面に 1 つだけ。送るのはそのときの socket)
  if (!stopDeviceReporting) stopDeviceReporting = startActiveDeviceReporting(reportDeviceActive);

  // #489 部屋の設定・メンバーが変わった。一覧を取り直し、開いている部屋なら情報とメンバーも取り直す
  // (読み込み直すまで「編集」が出ない・見出しの人数が古いままだった)
  s.on('room:updated', (data: { room_id?: unknown } | null) => {
    if (!data || typeof data.room_id !== 'string') return;
    const store = useRoomStore.getState();
    void fetchRoomsFromEvent();
    return store.refreshRoom(data.room_id);
  });

  return socket;
}

/** いまの socket が一度つながってから切れているか */
export function isSocketDisconnectedAfterConnect(): boolean {
  return everConnected && !!socket && !socket.connected;
}

export function getSocket(): Socket | null {
  return socket;
}

/**
 * 鍵を延ばしたとき (2026-11-12、docs/05 §5)。socket は作り直さず、次につなぎ直すときから新しい鍵を渡す。
 * ★ 作り直すと入っている部屋の記録 (roomRefs) が消える。本体は接続のときにしか鍵を見ないので、今の接続はそのまま使える
 * ★ socket が無い (ログアウト後) ときは何もしない
 */
export function updateSocketToken(token: string): void {
  if (!socket) return;
  socketToken = token;
}

export function disconnectSocket(): void {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  socketToken = null;
  roomRefs.clear();   // #505 新しい接続では入り直しから数える
}
