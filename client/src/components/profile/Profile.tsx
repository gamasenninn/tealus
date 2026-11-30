import { useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '../../stores/authStore';
import { useConfirm } from '../../stores/confirmStore';
import { api } from '../../services/api';
import { ArrowLeft, Settings, LogOut, RefreshCw } from 'lucide-react';
import BottomNav from '../common/BottomNav';
import { BUILD_ID } from '../../utils/buildVersion';
import { resetAppCache } from '../../services/resetAppCache';
import PushSubscribeButton from './PushSubscribeButton';
import './Profile.css';
import { isAdmin } from '../../utils/permissions';
import { useTransientMessage } from '../../hooks/useTransientMessage';
import { readVoiceVolumePercent, writeVoiceVolumePercent } from '../../utils/voiceVolume';

function Profile() {
  const { user, initialize, logout, setNotificationSound, setUser } = useAuthStore();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [displayName, setDisplayName] = useState(user?.display_name || '');
  const [statusMessage, setStatusMessage] = useState(user?.status_message || '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, flashMessage] = useTransientMessage();   // ★ リファクタリングループ 22: 続けて保存しても前のタイマーが消さない
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [chatFontSize, setChatFontSize] = useState(localStorage.getItem('chatFontSize') || 'medium');
  const [mdPreview, setMdPreview] = useState(localStorage.getItem('mdPreview') !== 'off');
  const [voiceVolume, setVoiceVolume] = useState(readVoiceVolumePercent);
  const [ttsReadAloud, setTtsReadAloud] = useState(localStorage.getItem('ttsReadAloud') === 'on');

  const showMessage = (msg: string) => {
    flashMessage(msg, 3000);
    setError('');
  };

  const showError = (msg: string) => {
    setError(msg);
    flashMessage('');
  };

  const handleProfileSave = async () => {
    setSaving(true);
    try {
      // ★ 応答の user をそのまま入れる (2026-10-29 改善ループ 21 回目)。initialize で取り直すと、走っている古い試行
      //   (保存の前に始まったもの) の結果を受け取って、保存したのに古い名前のままになることがあった
      const data = await api.updateProfile({ display_name: displayName, status_message: statusMessage });
      setUser(data.user);
      showMessage('プロフィールを更新しました');
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarClick = () => {
    fileInputRef.current?.click();
  };

  const handleAvatarChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const data = await api.uploadAvatar(file);
      if (data.user) setUser(data.user); else await initialize();   // ★ 保存と同じく応答の user を入れる
      showMessage('プロフィール画像を更新しました');
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
    e.target.value = '';
  };

  const handlePasswordChange = async () => {
    if (!currentPassword || !newPassword) {
      showError('現在のパスワードと新しいパスワードを入力してください');
      return;
    }
    setSaving(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      showMessage('パスワードを変更しました');
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleFontSizeChange = (size: string) => {
    setChatFontSize(size);
    localStorage.setItem('chatFontSize', size);
    document.documentElement.setAttribute('data-chat-font', size === 'medium' ? '' : size);
  };

  const avatarSrc = user?.avatar_url ? `/media/${user.avatar_url}` : null;

  return (
    <div className="profile-container">
      <header className="profile-header">
        <button className="profile-back-btn" onClick={() => navigate(-1)}><ArrowLeft size={22} /></button>
        <h1>設定・プロフィール</h1>
      </header>

      {message && <div className="profile-message success">{message}</div>}
      {error && <div className="profile-message error">{error}</div>}

      <div className="profile-section">
        <div className="profile-avatar-area" onClick={handleAvatarClick}>
          {avatarSrc ? (
            <img src={avatarSrc} alt="avatar" className="profile-avatar-img" />
          ) : (
            <div className="profile-avatar-placeholder">
              {user?.display_name?.charAt(0) || '?'}
            </div>
          )}
          <div className="profile-avatar-overlay">変更</div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleAvatarChange}
            hidden
          />
        </div>
        <div className="profile-employee-id">{user?.login_id}</div>
      </div>

      <div className="profile-section">
        <h2>基本情報</h2>
        <div className="profile-field">
          <label>表示名</label>
          <input
            value={displayName}
            onChange={e => setDisplayName(e.target.value)}
            placeholder="表示名"
            maxLength={50}
          />
        </div>
        <div className="profile-field">
          <label>ステータスメッセージ</label>
          <input
            value={statusMessage}
            onChange={e => setStatusMessage(e.target.value)}
            placeholder="ひとこと"
            maxLength={100}
          />
        </div>
        <button className="profile-save-btn" onClick={handleProfileSave} disabled={saving}>
          {saving ? '保存中...' : '保存'}
        </button>
      </div>

      <div className="profile-section">
        <h2>パスワード変更</h2>
        <div className="profile-field">
          <label>現在のパスワード</label>
          <input
            type="password"
            value={currentPassword}
            onChange={e => setCurrentPassword(e.target.value)}
            placeholder="現在のパスワード"
          />
        </div>
        <div className="profile-field">
          <label>新しいパスワード</label>
          <input
            type="password"
            value={newPassword}
            onChange={e => setNewPassword(e.target.value)}
            placeholder="新しいパスワード"
          />
        </div>
        <button className="profile-save-btn" onClick={handlePasswordChange} disabled={saving}>
          {saving ? '変更中...' : 'パスワード変更'}
        </button>
      </div>

      <div className="profile-section">
        <h2>トーク文字サイズ</h2>
        <div className="font-size-options">
          {[
            { value: 'small', label: '小' },
            { value: 'medium', label: '中' },
            { value: 'large', label: '大' },
          ].map(opt => (
            <button
              key={opt.value}
              className={`font-size-btn ${chatFontSize === opt.value ? 'active' : ''}`}
              onClick={() => handleFontSizeChange(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <p className="font-size-preview" style={{ fontSize: chatFontSize === 'small' ? '13px' : chatFontSize === 'large' ? '17px' : '15px' }}>
          プレビュー: こんにちは、Tealusです。
        </p>
      </div>

      <div className="profile-section">
        <h2>通知音</h2>
        <label className="notification-toggle">
          <input
            type="checkbox"
            checked={user?.notification_sound !== false}
            onChange={async (e) => {
              const on = e.target.checked;
              if (on) new Audio('/notification.wav').play().catch(() => {});
              try {
                await setNotificationSound(on);
              } catch {
                showError('通知音の設定を保存できませんでした');
              }
            }}
          />
          <span>メッセージ受信時に通知音を鳴らす</span>
        </label>
        {/* ★ 2026-10-08 アカウントごとの設定にした。プッシュ通知の音にも効く (通話の着信は対象外) */}
        <p className="profile-hint">どの端末で切り替えても、すべての端末に効きます。切ってもプッシュ通知は届きます (音だけ鳴らなくなります)。Android では画面の上に帯が出ず、通知の欄に静かに入ります。通話の着信は鳴ります。</p>
        {/* ★ #546 宛先が無い端末だけボタンを出す (iPhone はタップなしでは登録し直せない) */}
        <PushSubscribeButton />
      </div>

      <div className="profile-section">
        <h2>音声再生レベル</h2>
        <div className="volume-control">
          <input
            type="range"
            min="0"
            max="100"
            value={voiceVolume}
            onChange={(e) => {
              const val = parseInt(e.target.value);
              setVoiceVolume(val);
              writeVoiceVolumePercent(val);
            }}
          />
          <span className="volume-label">{voiceVolume}%</span>
        </div>
      </div>

      <div className="profile-section">
        <h2>AI回答の読み上げ</h2>
        <label className="notification-toggle">
          <input
            type="checkbox"
            checked={ttsReadAloud}
            onChange={(e) => {
              setTtsReadAloud(e.target.checked);
              localStorage.setItem('ttsReadAloud', e.target.checked ? 'on' : 'off');
            }}
          />
          <span>AI の回答を音声で読み上げる</span>
        </label>
        <p className="profile-hint">AI の応答を音声で読み上げます。Aivis Cloud を設定している場合は高品質音声で、未設定なら各端末のブラウザ標準音声 (Web Speech API) で発声します。</p>
      </div>

      <div className="profile-section">
        <h2>Markdownプレビュー</h2>
        <label className="notification-toggle">
          <input
            type="checkbox"
            checked={mdPreview}
            onChange={(e) => {
              setMdPreview(e.target.checked);
              localStorage.setItem('mdPreview', e.target.checked ? 'on' : 'off');
            }}
          />
          <span>メッセージをMarkdown形式で表示する</span>
        </label>
      </div>

      <div className="profile-actions">
        <button className="profile-reload-btn" onClick={async () => {
          const ok = await confirm({
            body: 'キャッシュをクリアしてリロードします。よろしいですか？',
            okLabel: 'リロード',
          });
          if (!ok) return;
          // #356 caches / serviceWorker が無い環境 (非セキュアコンテキスト等) では
          // ここで TypeError が飛び、reload にすら到達せず「押しても無反応」になっていた。
          // 消せるものは消し、消せなくても必ず reload まで進める (resetAppCache の中)。
          // ★ #528 #546 SW を消す前に今の宛先を覚える。読み込み直した画面が古い宛先を本体から外す
          await resetAppCache();
          location.reload();
        }}>
          <RefreshCw size={18} />
          <span>キャッシュクリア＆リロード</span>
        </button>
        {isAdmin(user) && (
          <button className="profile-admin-btn" onClick={() => navigate('/admin')}>
            <Settings size={18} />
            <span>管理ダッシュボード</span>
          </button>
        )}
        <button className="profile-logout-btn" onClick={() => { void logout(); }}>
          <LogOut size={18} />
          <span>ログアウト</span>
        </button>
      </div>

      {/* #356 実行中のバンドルを名乗らせる。実機で新旧を目視判定するための唯一の手段 */}
      <div className="profile-build-id" data-testid="profile-build-id">
        build {BUILD_ID || '(dev)'}
      </div>

      <BottomNav />
    </div>
  );
}

export default Profile;
