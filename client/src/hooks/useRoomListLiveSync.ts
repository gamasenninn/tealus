/**
 * 部屋の一覧の同期と新着の音 (構造改善 6-3、2026-12-03。構造的なレビュー 1 回目の 11)。
 *
 * ★ 以前は一覧の部品 (RoomList) の中にあり、「部品が載っていること」に頼っていた。
 *   #487・#502・#505 と音が 2 回・4 回鳴った件は全部ここから (部品が 2 つ・パネルの数だけ動いた)。
 *   今は外枠 (DesktopShell) が 1 回だけ呼ぶ。載る条件は前と同じ: ログインした画面の外枠で、マルチトークのパネルの中では呼ばない (enabled=false)
 * ★ 中身は RoomList から動かしただけ (部屋の数が変わったら張り直す・部屋が 0 なら何もしない も前と同じ)
 */
import { useEffect } from 'react';
import { useAuthStore } from '../stores/authStore';
import { useRoomStore, isRoomsFetchInflight, fetchRoomsFromEvent } from '../stores/roomStore';
import { getSocket, joinRoom, leaveRoom } from '../services/socket';
import { shouldPlayMessageSound, soundPrefsFor } from '../utils/messageSound';
import { shouldRefreshOnNewMessage } from '../utils/roomListRefresh';
import { claimTtsOnce } from '../services/ttsOnce';

export function useRoomListLiveSync(enabled: boolean): void {
  const rooms = useRoomStore((s) => s.rooms);
  const fetchRooms = useRoomStore((s) => s.fetchRooms);

  // Join all rooms for real-time updates on room list
  useEffect(() => {
    const socket = getSocket();
    if (!enabled || !socket || rooms.length === 0) return;

    // Join all rooms so we receive message:new events
    // ★ #505 出入りは窓口 (joinRoom / leaveRoom) で数える。部屋の画面も同じ部屋に入るので、
    //   片方が抜けてももう片方が入っていれば抜けない
    rooms.forEach((room) => joinRoom(room.id));

    // Re-join on reconnect (after background recovery)。★ つなぎ直しは数えずに直接入る
    const joinAllRooms = () => {
      rooms.forEach((room) => {
        socket.emit('room:join', room.id);
      });
      fetchRooms();   // ★ #538 切れていた間の新着・未読に追いつく (以前は入り直すだけだった)
    };
    socket.on('connect', joinAllRooms);

    const handleNewMessage = (msg: { id?: string; sender_id?: string; type?: string; room_id?: string; push_kind?: 'human' | 'machine' | 'off' }) => {
      // ★ この effect は部屋の数が変わったときしか張り直さないので、一覧と設定は届いた時点のものを読む
      const { rooms: current, error } = useRoomStore.getState();
      const known = shouldRefreshOnNewMessage(msg.room_id, current, { inflight: isRoomsFetchInflight(), failed: !!error });
      if (known) void fetchRoomsFromEvent();   // ★ 一覧に無い部屋 (管理者の見守り) では取り直さない (改善ループ 31)
      // ★ 12-13 フォーム 6: 同じ理由で、一覧に無い部屋では鳴らさない (管理者は入っていない部屋・1 対 1 の投稿でも鳴り、止める手段が無かった)。
      //   招かれた直後 (取り直しの最中) は known になるので、新しい部屋の最初の便は今までどおり鳴る
      if (!known) return;
      // ★ 自分・system メッセージ・通知音オフ・「このルームの通知」オフは鳴らさない (utils/messageSound)
      const room = current.find(r => r.id === msg.room_id);
      const me = useAuthStore.getState().user;
      const prefs = soundPrefsFor(room, me);   // ★ 1 対 1 は機械の投稿でも鳴らす (utils/messageSound)
      if (me && shouldPlayMessageSound(msg, me.id, prefs)) {
        // ★ 改善ループ 165: 同じ端末で 2 つのタブを開いていると 1 件で 2 回鳴った。読み上げと同じ「同じ端末で 1 回」の鍵を使う
        const play = () => { new Audio('/notification.wav').play().catch(() => {}); };
        if (msg.id) void claimTtsOnce(`sound|${msg.id}`).then((first) => { if (first) play(); });
        else play();
      }
    };

    socket.on('message:new', handleNewMessage);

    // ★ #532 一覧を取り直す (鳴らさない)。以前は新着と部屋の追加・変更だけで取り直していたので、
    //   最後の投稿を編集・削除してもプレビューが古いまま、別の端末で読んでも未読数とバッジが残った
    // ★ 同じ知らせは同じ人の全タブに届くので、タブどうしで分け合う (roomStore の fetchRoomsFromEvent、2026-11-01)
    const refresh = () => { void fetchRoomsFromEvent(); };
    socket.on('unread:changed', refresh);
    socket.on('message:updated', refresh);
    socket.on('message:deleted', refresh);

    return () => {
      socket.off('unread:changed', refresh);
      socket.off('message:updated', refresh);
      socket.off('message:deleted', refresh);
      socket.off('message:new', handleNewMessage);
      socket.off('connect', joinAllRooms);
      // Leave all rooms when leaving room list (★ #505 窓口を通す。開いている部屋の画面がいれば抜けない)
      rooms.forEach((room) => leaveRoom(room.id));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, rooms.length, fetchRooms]);   // ★ 張り直すのは前と同じく部屋の数が変わったとき
}
