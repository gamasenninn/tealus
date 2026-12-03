/**
 * Desktop 2-pane shell (#237 Phase 1)
 *
 * Mobile (< 1024px): sidebar 非表示、main pane 全画面 (既存 mobile UX 維持)
 * Desktop (>= 1024px): sidebar (RoomList) + main pane (Outlet) の 2-pane layout
 *
 * CSS media query で切替、JS state branching なし。
 * 認証必須 routes をラップする (PrivateRoute → DesktopShell → 各画面)。
 *
 * ★ #487 RoomList はこのサイドバーの 1 つだけ。スマホでも CSS で隠しているだけで常に動いている
 *   (トークを開いている間もほかの部屋の新着の音を鳴らす)。`/talk` では本体に一覧を置かず、
 *   スマホはサイドバーを全画面で出す (.desktop-shell--talk)。以前は本体にも置いて、一覧が 2 つ動いていた
 */
import { Outlet, useLocation } from 'react-router-dom';
import RoomList from '../room-list/RoomList';
import { useRoomListLiveSync } from '../../hooks/useRoomListLiveSync';
import { useMultiTalkStore } from '../../stores/multiTalkStore';
import { isEmbeddedInSameApp } from '../../utils/embedded';
import './DesktopShell.css';

function DesktopShell() {
  const { pathname, search } = useLocation();
  const sidebarHidden = useMultiTalkStore((s) => s.sidebarHidden);
  const embedded = new URLSearchParams(search).get('embed') === 'true' || isEmbeddedInSameApp();
  // ★ 部屋の一覧の同期と新着の音はここで 1 回だけ (構造改善 6-3、2026-12-03。以前は RoomList の中)。パネルの中では動かさない (#502・改善ループ 139)
  useRoomListLiveSync(!embedded);
  // ★ #502 マルチトークのパネルの中身 (iframe の `/rooms/:id?embed=true`) では一覧を出さず、動かさない。
  //   包んでいたので、見えない RoomList がパネルの数だけ動き、通知音が重なっていた (パネル 3 枚で 4 回)。
  //   新着の音は外側の 1 つが鳴らす
  // ★ 改善ループ 139: URL だけでなく「親も同じ Tealus の画面か」でも見る。パネルの中で検索・ファイルへ移ると embed=true が落ち、
  //   一覧が動き出して新着の音が 2 回鳴っていた
  if (embedded) {
    return <Outlet />;
  }
  const onTalk = pathname === '/talk';
  // ★ #502 `/multi` では一覧は RoomList 1 つだけ (押すとパネルを開く)。幅が狭くても出す。
  //   ツールバーで隠せるのは `/multi` の中だけ
  const onMulti = pathname === '/multi';
  const cls = ['desktop-shell'];
  if (onTalk) cls.push('desktop-shell--talk');
  if (onMulti) cls.push('desktop-shell--multi');
  if (onMulti && sidebarHidden) cls.push('desktop-shell--sidebar-hidden');
  return (
    <div className={cls.join(' ')}>
      <aside className="desktop-sidebar">
        <RoomList />
      </aside>
      <main className="desktop-main">
        <Outlet />
      </main>
    </div>
  );
}

export default DesktopShell;
