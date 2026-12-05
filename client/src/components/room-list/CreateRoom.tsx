import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRoomStore } from '../../stores/roomStore';
import { api } from '../../services/api';
import type { User } from '../../types';
import './CreateRoom.css';

interface CreateRoomProps {
  onClose: () => void;
}

function CreateRoom({ onClose }: CreateRoomProps) {
  const [mode, setMode] = useState<'select' | 'direct' | 'group'>('select'); // select, direct, group
  const [users, setUsers] = useState<User[]>([]);
  const [groupName, setGroupName] = useState('');
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [error, setError] = useState('');
  // ★ 同じ名前のグループがほかにあった (2026-11-05 小野さん判断 2)。作ったうえで、閉じずに知らせる
  const [sameName, setSameName] = useState<{ roomId: string; count: number } | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);   // 押した瞬間に効かせる (state は次の描き直しまで変わらない)
  const { createGroup, createDirect } = useRoomStore();
  const navigate = useNavigate();

  useEffect(() => {
    api.getUsers().then((data) => setUsers(data.users || [])).catch(() => {});
  }, []);

  const handleCreateDirect = async (userId: string) => {
    try {
      const data = await createDirect(userId);
      onClose();
      navigate(`/rooms/${data.room.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateGroup = async () => {
    if (!groupName.trim()) {
      setError('グループ名を入力してください');
      return;
    }
    // ★ 改善ループ 149: 作っている間は 2 回目を受けない。以前は「作成」を続けて押すと同じ部屋が 2 つできた
    //   (本体は同じ名前を数えるだけで、作るのは止めない)
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const data = await createGroup(groupName, selectedUsers);
      if ((data.same_name_rooms ?? 0) > 0) {
        setSameName({ roomId: data.room.id, count: data.same_name_rooms! });
        return;
      }
      onClose();
      navigate(`/rooms/${data.room.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const toggleUser = (userId: string) => {
    setSelectedUsers((prev) =>
      prev.includes(userId)
        ? prev.filter((id) => id !== userId)
        : [...prev, userId]
    );
  };

  return (
    <div className="create-room-overlay" onClick={onClose}>
      <div className="create-room-modal" onClick={(e) => e.stopPropagation()}>
        {sameName && (
          <>
            <h2>グループを作りました</h2>
            <p className="create-room-notice">
              同じ名前のグループがほかに {sameName.count} つあります。同じ用途の部屋が重なっていないか確かめてください
              (重なっていたら、使わない方を削除できます)
            </p>
            <button className="create-room-submit" onClick={() => { onClose(); navigate(`/rooms/${sameName.roomId}`); }}>作った部屋を開く</button>
          </>
        )}

        {!sameName && mode === 'select' && (
          <>
            <h2>新しいトーク</h2>
            <div className="create-room-options">
              <button onClick={() => setMode('direct')}>1対1トーク</button>
              <button onClick={() => setMode('group')}>グループ作成</button>
            </div>
            <button className="create-room-cancel" onClick={onClose}>キャンセル</button>
          </>
        )}

        {!sameName && mode === 'direct' && (
          <>
            <h2>相手を選択</h2>
            {error && <div className="create-room-error">{error}</div>}
            <div className="create-room-user-list">
              {users.map((u) => (
                <div key={u.id} className="create-room-user" onClick={() => handleCreateDirect(u.id)}>
                  <span>{u.display_name}</span>
                  <span className="create-room-emp-id">{u.login_id}</span>
                </div>
              ))}
            </div>
            <button className="create-room-cancel" onClick={() => setMode('select')}>戻る</button>
          </>
        )}

        {!sameName && mode === 'group' && (
          <>
            <h2>グループ作成</h2>
            {error && <div className="create-room-error">{error}</div>}
            <input
              type="text"
              placeholder="グループ名"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              className="create-room-input"
            />
            <div className="create-room-user-list">
              {users.map((u) => (
                <div
                  key={u.id}
                  className={`create-room-user ${selectedUsers.includes(u.id) ? 'selected' : ''}`}
                  onClick={() => toggleUser(u.id)}
                >
                  <span>{u.display_name}</span>
                  {selectedUsers.includes(u.id) && <span className="check-mark">✓</span>}
                </div>
              ))}
            </div>
            <button className="create-room-submit" onClick={handleCreateGroup} disabled={creating}>{creating ? '作成中…' : '作成'}</button>
            <button className="create-room-cancel" onClick={() => setMode('select')}>戻る</button>
          </>
        )}
      </div>
    </div>
  );
}

export default CreateRoom;
