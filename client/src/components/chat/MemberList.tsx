import { useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '../../stores/authStore';
import { useRoomStore } from '../../stores/roomStore';
import { useConfirm } from '../../stores/confirmStore';
import { api } from '../../services/api';
import { useBusy } from '../../hooks/useBusy';
import { Pencil } from 'lucide-react';
import RoomSettings from './RoomSettings';
import { canInviteToRoom, canDeleteRoom, isAdmin as isSystemAdmin } from '../../utils/permissions';
import type { RoomMember, User } from '../../types';
import { isEmbeddedInSameApp } from '../../utils/embedded';
import './MemberList.css';

// server の room members 応答は user_id を持ち、role は room 内 role ('admin' | 'member')。
// types.ts の RoomMember (role = UserRole) と食い違うため local に補正する。
type MemberEntry = Omit<RoomMember, 'role'> & { user_id: string; role?: string };

interface MemberListProps {
  roomId: string;
  onClose: () => void;
}

function MemberList({ roomId, onClose }: MemberListProps) {
  const { user } = useAuthStore();
  const { currentRoom, members, selectRoom } = useRoomStore();
  const memberList = members as MemberEntry[];
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [allUsers, setAllUsers] = useState<User[]>([]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [menuTarget, setMenuTarget] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [groupName, setGroupName] = useState(currentRoom?.name || '');
  const iconInputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState('');

  const myRole = memberList.find(m => m.user_id === user!.id)?.role;
  const isSysAdmin = isSystemAdmin(user);
  // ★ システム管理者は、どのグループ部屋でも部屋の管理者と同じ操作ができる (2026-10-31 小野さん判断 5、docs/02)
  const isAdmin = myRole === 'admin' || isSysAdmin;

  const handleSaveName = async () => {
    if (!groupName.trim()) return;
    try {
      await api.updateRoom(roomId, { name: groupName.trim() });
      await selectRoom(roomId);
      setEditingName(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleIconChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await api.uploadRoomIcon(roomId, file);
      await selectRoom(roomId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openAddModal = async () => {
    try {
      const data = await api.getUsers();
      const memberIds = memberList.map(m => m.user_id);
      setAllUsers(data.users.filter(u => !memberIds.includes(u.id)));
      setSelectedUsers([]);
      setShowAddModal(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleUserSelection = (userId: string) => {
    setSelectedUsers(prev =>
      prev.includes(userId) ? prev.filter(id => id !== userId) : [...prev, userId]
    );
  };

  // ★ 改善ループ 151: 足している間は 2 回目を受けない。以前は「追加」を続けて押すと、入っているのに「既にメンバーです」と赤く出た
  const [adding, runAdd] = useBusy();
  const handleAddMembers = () => runAdd(async () => {
    try {
      for (const userId of selectedUsers) {
        await api.addMember(roomId, userId);
      }
      await selectRoom(roomId);
      setShowAddModal(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  });

  const handleLeave = async () => {
    const ok = await confirm({
      title: '退会',
      body: 'このグループを退会しますか？\n退会するとこのグループのメッセージは閲覧できなくなります。',
      okLabel: '退会',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.leaveRoom(roomId);
      // ★ 改善ループ 140: マルチトークのパネルでは移らない (一覧の無い「左から選んで」だけの画面で行き止まりになった)。外側がパネルを閉じる
      if (!isEmbeddedInSameApp()) navigate('/talk');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // #485-2 部屋の削除。人は退会しかできず、最後の 1 人が抜けると誰もいない部屋が残っていた
  const canDelete = canDeleteRoom(currentRoom, user?.id, memberList.map(m => m.user_id), isSysAdmin);
  // ★ #643 システム管理者は人が残っていても消せるので、確認で残っている人数を見せる (消すと全員の画面から消える)
  const othersLeft = memberList.filter(m => m.user_id !== user?.id).length;
  const handleDeleteRoom = async () => {
    const ok = await confirm({
      title: 'グループを削除',
      body: othersLeft > 0
        ? `このグループには、ほかに ${othersLeft} 人のメンバーがいます。削除すると全員の画面から消え、メッセージもすべて消えて元に戻せません。削除しますか？`
        : 'このグループを削除しますか？\nメッセージもすべて消え、元に戻せません。',
      okLabel: '削除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteRoom(roomId);
      await useRoomStore.getState().fetchRooms();
      if (!isEmbeddedInSameApp()) navigate('/talk');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleKick = async (userId: string, displayName: string) => {
    const ok = await confirm({
      body: `${displayName}をこのグループから退会させますか？`,
      okLabel: '退会させる',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.kickMember(roomId, userId);
      await selectRoom(roomId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRoleChange = async (userId: string, newRole: string) => {
    try {
      await api.changeMemberRole(roomId, userId, newRole);
      await selectRoom(roomId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // ★ 2026-10-08 DM は個人設定 (このルームの通知・音声の連続再生) だけ。それまで DM にはこの画面の入口が無かった
  if (currentRoom?.type === 'direct') {
    return (
      <div className="member-list-overlay" onClick={onClose}>
        <div className="member-list-modal" onClick={e => e.stopPropagation()}>
          <RoomSettings
            roomId={roomId}
            currentRoom={currentRoom}
            isAdmin={false}
            isSysAdmin={false}
            selectRoom={selectRoom}
            personalOnly
          />
          <button className="member-close-btn" onClick={onClose}>閉じる</button>
        </div>
      </div>
    );
  }

  return (
    <div className="member-list-overlay" onClick={onClose}>
      <div className="member-list-modal" onClick={e => { e.stopPropagation(); if (menuTarget) setMenuTarget(null); }}>
        <div className="group-settings">
          <div className="group-icon-area" onClick={() => isAdmin && iconInputRef.current?.click()}>
            {currentRoom?.icon_url ? (
              <img src={`/media/${currentRoom.icon_url}`} alt="" className="group-icon-img" />
            ) : (
              <span className="group-icon-placeholder">👥</span>
            )}
            {isAdmin && <div className="group-icon-overlay">変更</div>}
            <input ref={iconInputRef} type="file" accept="image/*" onChange={handleIconChange} hidden />
          </div>
          <div className="group-name-area">
            {editingName ? (
              <div className="group-name-edit">
                <input value={groupName} onChange={e => setGroupName(e.target.value)} autoFocus />
                <button className="group-name-save" onClick={handleSaveName}>✓</button>
                <button className="group-name-cancel" onClick={() => { setEditingName(false); setGroupName(currentRoom?.name || ''); }}>✕</button>
              </div>
            ) : (
              <div className="group-name-display">
                <span>{currentRoom?.name}</span>
                {isAdmin && <button className="group-name-edit-btn" onClick={() => setEditingName(true)}><Pencil size={14} /></button>}
              </div>
            )}
          </div>
        </div>

        {/* ★ 改善ループ 148 (11-30 承認 5): 個人設定 (このルームの通知・音声の連続再生) をメンバー一覧より上へ。
            以前はメンバー一覧・追加/退会ボタンの下にあり、部屋ごとの通知オフを使っていた人は 254 の所属のうち 2 件だった */}
        <RoomSettings roomId={roomId} currentRoom={currentRoom} isAdmin={false} isSysAdmin={false} selectRoom={selectRoom} personalOnly />

        <h3>メンバー一覧</h3>

        {error && <div className="member-error">{error}</div>}

        <div className="member-items">
          {memberList.map(m => (
            <div key={m.user_id} className="member-item">
              <div className="member-main">
                <div className="member-info">
                  {m.role === 'admin' && <span className="member-crown">👑</span>}
                  <span className="member-name">{m.display_name}</span>
                  {m.role === 'admin' && <span className="member-role-label">グループ管理者</span>}
                  {/* ★ 利用停止の人も一覧には残す (誰がいたかは分かる)。人数には数えない (改善ループ 10-13 の 4.) */}
                  {m.is_active === false && <span className="member-inactive">利用停止</span>}
                </div>
                {/* ★ #591 プロフィールの「ひとこと」。以前は書けるのに誰の画面にも出なかった */}
                {m.status_message?.trim() && <div className="member-status">{m.status_message}</div>}
              </div>
              {isAdmin && m.user_id !== user!.id && (
                <button className="member-menu-btn" onClick={() => setMenuTarget(menuTarget === m.user_id ? null : m.user_id)}>
                  ...
                </button>
              )}
              {menuTarget === m.user_id && (
                <div className="member-menu">
                  {m.role === 'member' ? (
                    <button onClick={() => handleRoleChange(m.user_id, 'admin')}>グループ管理者にする</button>
                  ) : (
                    <button onClick={() => handleRoleChange(m.user_id, 'member')}>グループ管理者を解除</button>
                  )}
                  <button className="member-menu-danger" onClick={() => handleKick(m.user_id, m.display_name)}>退会させる</button>
                </div>
              )}
            </div>
          ))}
        </div>

        <div className="member-actions">
          {canInviteToRoom(user) && (
            <button className="member-add-btn" onClick={openAddModal}>+ メンバーを追加</button>
          )}
          <button className="member-leave-btn" onClick={handleLeave}>このグループを退会</button>
          {canDelete && (
            <button className="member-leave-btn" onClick={handleDeleteRoom}>このグループを削除</button>
          )}
        </div>

        <RoomSettings
          roomId={roomId}
          currentRoom={currentRoom}
          isAdmin={isAdmin}
          isSysAdmin={isSysAdmin}
          selectRoom={selectRoom}
          hidePersonal
        />

        <button className="member-close-btn" onClick={onClose}>閉じる</button>
      </div>

      {showAddModal && (
        <div className="member-add-overlay" onClick={() => setShowAddModal(false)}>
          <div className="member-add-modal" onClick={e => e.stopPropagation()}>
            <h3>メンバーを追加</h3>
            <div className="member-add-list">
              {allUsers.length === 0 && <p className="member-add-empty">追加できるユーザーがいません</p>}
              {allUsers.map(u => (
                <label key={u.id} className="member-add-item">
                  <input
                    type="checkbox"
                    checked={selectedUsers.includes(u.id)}
                    onChange={() => toggleUserSelection(u.id)}
                  />
                  <span>{u.display_name}（{u.login_id}）</span>
                </label>
              ))}
            </div>
            <div className="member-add-buttons">
              <button className="member-add-cancel" onClick={() => setShowAddModal(false)}>キャンセル</button>
              <button className="member-add-submit" onClick={handleAddMembers} disabled={selectedUsers.length === 0 || adding}>
                追加（{selectedUsers.length}人）
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default MemberList;
