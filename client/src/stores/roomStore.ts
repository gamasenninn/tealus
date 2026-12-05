import { create } from 'zustand';
import { api } from '../services/api';
import { syncBadgeFromRooms } from '../services/appBadge';
import { getCachedRoomView, cacheRoomView, evictRoomView, isGoneFromRoom } from './roomViewCache';
import type { Room, RoomMember } from '../types';

/** #600 最後に開こうとした部屋。取りに行っている間に別の部屋へ移ったら、遅れて届いた応答を書かない */
let selecting: string | null = null;

interface RoomState {
  rooms: Room[];
  currentRoom: Room | null;
  members: RoomMember[];
  lastReadMessageId: string | null;
  error: string | null;
  fetchRooms: () => Promise<void>;
  /** ★ ログアウトで一覧・開いていた部屋を捨てる。走っている取り直しの応答も捨てる (改善ループ 16 回目) */
  reset: () => void;
  selectRoom: (roomId: string) => Promise<void>;
  /** #489 開いている部屋の情報とメンバーだけを取り直す (既読の位置は動かさない)。別の部屋なら何もしない */
  refreshRoom: (roomId: string) => Promise<void>;
  clearCurrentRoom: () => void;
  createGroup: (name: string, memberIds: string[]) => Promise<{ room: Room; same_name_rooms?: number }>;
  createDirect: (partnerId: string) => Promise<{ room: Room }>;
  updateRoomInList: (roomId: string, updates: Partial<Room>) => void;
}

// ★ 部屋の一覧の取り直しを、同じ人のタブどうしで分け合う (2026-11-01)。
//   既読 1 回ごとに全タブへ unread:changed が届き、14〜22 タブがそれぞれ取り直していた (まとめは 1 タブの中だけ)。
//   名前に利用者の ID を入れる (同じブラウザの別の人の一覧を受け取らない)。BroadcastChannel の無いブラウザでは今までどおり
let roomsChannel: BroadcastChannel | null = null;
/** 一覧に入れた結果の「取りに行った時刻」。これより古い結果では上書きしない */
let roomsAppliedStartedAt = 0;

/** 他のタブが「取りに行き始めた」と言った時刻のうち、いちばん新しいもの (改善ループ 150) */
let roomsPeerFetchingSince = 0;
/** 結果が届くのを待っている人たち (届いたら起こす) */
const roomsAppliedWaiters = new Set<() => void>();

interface SharedRooms { startedAt: number; rooms: Room[] }
/** 取りに行き始めた知らせ。古い版の画面は rooms が無い便を捨てるので、混ざっても害が無い */
interface SharedFetching { fetchingSince: number }

function applyRooms(rooms: Room[], startedAt: number): boolean {
  if (startedAt < roomsAppliedStartedAt) return false;
  roomsAppliedStartedAt = startedAt;
  useRoomStore.setState({ rooms, error: null });
  // PWA App Badge を foreground でも自動 sync (#badge SPIKE、5/12)
  syncBadgeFromRooms(rooms);
  for (const wake of [...roomsAppliedWaiters]) wake();
  return true;
}

/** ログインした人の一覧の共有を始める (一覧の画面が呼ぶ)。同じ人なら何度呼んでも 1 本 */
export function bindRoomsChannel(userId: string): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const name = `tealus-rooms:${userId}`;
  if (roomsChannel?.name === name) return;
  roomsChannel?.close();
  roomsChannel = new BroadcastChannel(name);
  roomsChannel.onmessage = (e: MessageEvent<SharedRooms & Partial<SharedFetching>>) => {
    const d = e.data;
    if (d && typeof d.fetchingSince === 'number') { roomsPeerFetchingSince = Math.max(roomsPeerFetchingSince, d.fetchingSince); return; }
    if (!d || !Array.isArray(d.rooms) || typeof d.startedAt !== 'number') return;
    applyRooms(d.rooms, d.startedAt);
  };
}

function unbindRoomsChannel(): void {
  roomsChannel?.close();
  roomsChannel = null;
  roomsAppliedStartedAt = 0;
  roomsPeerFetchingSince = 0;
}

/**
 * socket の知らせで一覧を取り直す (2026-11-01)。少しだけ (0〜maxJitterMs) 待ち、その間に
 * 「知らせより後に取りに行った」結果が他のタブから届いていれば、自分は取りに行かない
 */
export function fetchRoomsFromEvent(maxJitterMs = 300, peerWaitMs = 3000): Promise<void> {
  const eventAt = Date.now();
  if (!roomsChannel) return useRoomStore.getState().fetchRooms();
  return new Promise<void>((resolve) => {
    const fetchSelf = () => { void Promise.resolve(useRoomStore.getState().fetchRooms()).finally(resolve); };
    setTimeout(() => {
      if (roomsAppliedStartedAt >= eventAt) { resolve(); return; }
      // ★ 改善ループ 150: 知らせより後に他のタブが取りに行き始めていたら、その結果を待つ。
      //   裏のタブはタイマーが 1 秒刻みに揃うので、ずらして待っても全タブが同じ刻みで起き、先のタブの結果が届く前に
      //   それぞれ取りに行っていた (出来事 1 つにつき窓の数だけ GET /api/rooms)。
      //   結果が届かなければ (そのタブが失敗した・閉じた)、待ったあと自分で取りに行く
      if (roomsPeerFetchingSince < eventAt) { fetchSelf(); return; }
      const settle = (viaPeer: boolean) => {
        clearTimeout(timer);
        roomsAppliedWaiters.delete(onApplied);
        if (viaPeer) resolve(); else fetchSelf();
      };
      const onApplied = () => { if (roomsAppliedStartedAt >= eventAt) settle(true); };
      const timer = setTimeout(() => settle(false), peerWaitMs);
      roomsAppliedWaiters.add(onApplied);
    }, Math.random() * maxJitterMs);
  });
}

let roomsInflight: Promise<void> | null = null;
/** 部屋一覧の取り直しが走っているか (新着で取り直すかの判断に使う、改善ループ 32) */
export function isRoomsFetchInflight(): boolean { return roomsInflight !== null; }
let roomsAgain = false;
/** reset のたびに進める。取り直しの応答は、出したときと同じ世代のときだけ入れる */
let roomsGeneration = 0;

export const useRoomStore = create<RoomState>()((set, get) => ({
  rooms: [],
  currentRoom: null,
  members: [],
  lastReadMessageId: null,
  error: null,

  reset: () => {
    roomsGeneration++;
    roomsAgain = false;
    unbindRoomsChannel();   // ★ ログアウトしたら、他のタブから配られても入れない
    set({ rooms: [], currentRoom: null, members: [], lastReadMessageId: null, error: null });
    syncBadgeFromRooms([]);
  },

  fetchRooms: () => {
    // ★ 走っている間に来た呼び出しはまとめ、終わった後に 1 回だけ取り直す (改善ループ 14 回目)。
    //   部屋を開く 1 操作で 2〜3 本重なっていた (既読の後・socket の知らせ・一覧の画面)。
    //   まとめた人も「呼んだ後の状態」を受け取れるよう、取り直しが終わってから解決する
    if (roomsInflight) { roomsAgain = true; return roomsInflight; }
    roomsInflight = (async () => {
      do {
        roomsAgain = false;
        const gen = roomsGeneration;
        const startedAt = Date.now();
        roomsChannel?.postMessage({ fetchingSince: startedAt } satisfies SharedFetching);   // ★ 取りに行き始めたことも配る (改善ループ 150)
        try {
          const data = await api.getRooms();
          if (gen !== roomsGeneration) return;   // ★ 途中でログアウトした = 前の人の一覧なので捨てる
          if (applyRooms(data.rooms, startedAt)) {
            roomsChannel?.postMessage({ startedAt, rooms: data.rooms } satisfies SharedRooms);   // ★ 同じ人の他のタブへ配る
          }
        } catch {
          if (gen !== roomsGeneration) return;
          set({ error: 'ルーム一覧の取得に失敗しました' });
        }
      } while (roomsAgain);
    })().finally(() => { roomsInflight = null; });
    return roomsInflight;
  },

  selectRoom: async (roomId) => {
    selecting = roomId;
    // ★ #600 別の部屋を開くときは、前に開いたときの見出し・メンバーを先に出す (取り直しが届くまで空にしない)。
    //   未読の区切り (lastReadMessageId) は出さない: 取り直した値で決める
    const cached = get().currentRoom?.id !== roomId ? getCachedRoomView(roomId) : undefined;
    if (cached) set({ currentRoom: cached.room, members: cached.members, lastReadMessageId: null });
    try {
      const data = await api.getRoom(roomId);
      if (selecting !== roomId) return;
      cacheRoomView(roomId, { room: data.room, members: data.members });
      set({ currentRoom: data.room, members: data.members, lastReadMessageId: data.last_read_message_id ?? null, error: null });
    } catch (err) {
      if (selecting !== roomId) return;
      // ★ #600 外された・消された部屋なら、覚えた見出しを捨てて画面からも消す
      if (isGoneFromRoom(err)) {
        evictRoomView(roomId);
        if (get().currentRoom?.id === roomId) set({ currentRoom: null, members: [], lastReadMessageId: null });
      }
      // ★ #592 理由を添える (以前は権限が無いのも圏外も同じ定型文だった。サーバの文・通信の案内は日本語)
      set({ error: `ルームを開けませんでした: ${err instanceof Error ? err.message : String(err)}` });
    }
  },

  refreshRoom: async (roomId) => {
    if (get().currentRoom?.id !== roomId) return;
    try {
      const data = await api.getRoom(roomId);
      // ★ 取りに行っている間に別の部屋へ移っていたら書かない
      if (get().currentRoom?.id !== roomId) return;
      cacheRoomView(roomId, { room: data.room, members: data.members });   // #600
      set({ currentRoom: data.room, members: data.members });
    } catch {
      // 取り直しに失敗しても今の表示は残す (次の変化か読み込み直しで追いつく)
    }
  },

  clearCurrentRoom: () => {
    set({ currentRoom: null, members: [], lastReadMessageId: null });
  },

  createGroup: async (name, memberIds) => {
    const data = await api.createGroup(name, memberIds);
    await get().fetchRooms();
    return data;
  },

  createDirect: async (partnerId) => {
    const data = await api.createDirect(partnerId);
    await get().fetchRooms();
    return data;
  },

  updateRoomInList: (roomId, updates) => {
    set((state) => ({
      rooms: state.rooms.map((r) =>
        r.id === roomId ? { ...r, ...updates } : r
      ),
    }));
  },
}));
