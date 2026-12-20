import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from './stores/authStore';
import { useCapabilityStore } from './stores/capabilityStore';
import { useCallNotification } from './hooks/useCallNotification';
import { useVisualViewportVars } from './hooks/useVisualViewportVars';
import Login from './components/auth/Login';
import SsoAppLogin from './components/auth/SsoAppLogin';
import SsoCliLogin from './components/auth/SsoCliLogin';
import MonitorPage from './components/monitor/MonitorPage';   // docs/19 モニター画面
import HomeRoute from './components/home/HomeRoute';
import TalkPage from './components/room-list/TalkPage';
import ChatRoom from './components/chat/ChatRoom';
import AdminDashboard from './components/admin/AdminDashboard';
import Profile from './components/profile/Profile';
import SearchPage from './components/search/SearchPage';
import TaskPage from './components/tasks/TaskPage';   // docs/16 タスク一覧
import MediaGallery from './components/media/MediaGallery';
import MultiTalk from './components/multi/MultiTalk';
import SharePage from './components/share/SharePage';
import IncomingCallModal from './components/call/IncomingCallModal';
import CallWindow from './components/call/CallWindow';
import CallBanner from './components/call/CallBanner';
import ConfirmModal from './components/common/ConfirmModal';
import UpdateBanner from './components/common/UpdateBanner';
import PushOnboardingBanner, { bannerPlacement } from './components/common/PushOnboardingBanner';

/** 通知の案内の帯を、画面に合わせた置き場で出す (部屋の画面では入力欄に重ねない、11-27)。BrowserRouter の中で使う */
function PlacedPushOnboarding(props: Omit<React.ComponentProps<typeof PushOnboardingBanner>, 'placement'>) {
  const { pathname } = useLocation();
  return <PushOnboardingBanner {...props} placement={bannerPlacement(pathname)} />;
}
import ForcePasswordChange from './components/auth/ForcePasswordChange';
import TtsStopButton from './components/common/TtsStopButton';
import DesktopShell from './components/layout/DesktopShell';
import './index.css';

function PrivateRoute({ children }: { children: ReactNode }) {
  const { user, isLoading } = useAuthStore();
  if (isLoading) return <div className="loading">読み込み中...</div>;
  return user ? children : <Navigate to="/login" />;
}

/**
 * 本体につながらないまま開いたとき (2026-10-27 小野さん判断)。★ 以前は鍵を消してログイン画面に落とし、
 * 電波が戻ってもパスワードの入れ直しになっていた。鍵は残し、10 秒ごとと電波が戻ったときにつなぎ直す
 */
function OfflineScreen({ onRetry, onLogout }: { onRetry: () => Promise<void>; onLogout: () => Promise<void> }) {
  useEffect(() => {
    const retry = () => { void onRetry(); };
    const timer = setInterval(retry, 10_000);
    window.addEventListener('online', retry);
    return () => { clearInterval(timer); window.removeEventListener('online', retry); };
  }, [onRetry]);
  return (
    <div className="loading offline-screen">
      <p>Tealus につながっていません</p>
      <p className="offline-screen-sub">電波が戻ると、自動でつなぎ直します (ログインはそのままです)</p>
      <button type="button" onClick={() => { void onRetry(); }}>もう一度つなぐ</button>
      <button type="button" className="offline-screen-logout" onClick={() => { void onLogout().finally(() => window.location.assign('/login')); }}>別のアカウントでログインする</button>
    </div>
  );
}

function App() {
  const { initialize, isLoading, user, offline, logout, pushActiveSubscriptions, pushHadSubscriptions, notePushRegistered } = useAuthStore();
  const realtimeVoiceAvailable = useCapabilityStore((s) => s.realtimeVoiceAvailable);
  const { incomingCall, activeCall, acceptCall, rejectCall, endCall, getCallUrl } = useCallNotification();

  // ★ 見えている領域を CSS 変数 (--vvh / --vvt) に流す。モーダルがキーボードの裏に
  //   入るのを防ぐため (2026-08-29)。置くだけで挙動は変わらず、使うのは CSS 側。
  useVisualViewportVars();

  // ★ 改善ループ 140→142: 通話の間は音を掴む。掴むのは通話の窓 (CallWindow) が開けたときだけ

  useEffect(() => {
    initialize();
    // Load font size setting from localStorage
    const fontSize = localStorage.getItem('chatFontSize') || 'medium';
    document.documentElement.setAttribute('data-chat-font', fontSize === 'medium' ? '' : fontSize);
  }, [initialize]);

  if (isLoading) {
    return <div className="loading">読み込み中...</div>;
  }
  if (offline && !user) {
    return <OfflineScreen onRetry={initialize} onLogout={logout} />;
  }
  // ★ 管理者が決めたパスワードのままなら、変えるまでこの画面だけ (2026-10-29 小野さん判断 7)
  if (user?.must_change_password) {
    return <ForcePasswordChange />;
  }

  const callUrl = getCallUrl();

  return (
    <BrowserRouter>
      {/* #356 ログイン前でも古いまま張り付かないよう user 判定の外に置く */}
      <UpdateBanner />
      <ConfirmModal />
      {user && <TtsStopButton />}
      {/* ★ 2026-10-29 初めての人への通知の案内 (許可の問いの前に説明する・iPhone の Safari ではホーム画面に追加) */}
      {user && <PlacedPushOnboarding activeSubscriptions={pushActiveSubscriptions} hadSubscriptions={pushHadSubscriptions} onRegistered={notePushRegistered} />}
      {user && realtimeVoiceAvailable && incomingCall && (
        <IncomingCallModal
          callerName={incomingCall.callerName}
          onAccept={acceptCall}
          onReject={rejectCall}
        />
      )}
      {user && realtimeVoiceAvailable && activeCall && callUrl && (
        <CallWindow callUrl={callUrl} onEnd={endCall} />
      )}
      {user && realtimeVoiceAvailable && activeCall && (
        <CallBanner />
      )}
      <Routes>
        <Route path="/login" element={<Login />} />
        {/* ブラウザから「Tealus でログイン」(docs/11 §5.5)。★ 自分でログインの有無を見るので PrivateRoute の外 */}
        <Route path="/sso/app-login" element={<SsoAppLogin />} />
        <Route path="/sso/cli-login" element={<SsoCliLogin />} />
        {/* docs/19 モニター画面。★ ログイン必須の枠の外 (§5.2.1: 札で開く段が来ても先に /login へ飛ばさない)。ログインの有無はページが見る */}
        <Route path="/monitor" element={<MonitorPage />} />
        {/* 認証必須 routes は DesktopShell でラップ (#237 Phase 1)
            Mobile (< 1024px): shell の sidebar 非表示で main 全画面 (既存 UX 維持)
            Desktop (>= 1024px): sidebar (RoomList) + main pane (各画面) の 2-pane */}
        <Route element={<PrivateRoute><DesktopShell /></PrivateRoute>}>
          <Route path="/" element={<HomeRoute />} />
          <Route path="/talk" element={<TalkPage />} />
          <Route path="/rooms/:roomId" element={<ChatRoom />} />
          <Route path="/rooms/:roomId/gallery" element={<MediaGallery />} />
          <Route path="/profile" element={<Profile />} />
          <Route path="/search" element={<SearchPage />} />
          <Route path="/tasks" element={<TaskPage />} />
          <Route path="/admin" element={<AdminDashboard />} />
          <Route path="/multi" element={<MultiTalk />} />
          <Route path="/share" element={<SharePage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;
