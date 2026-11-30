import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Share2, Search } from 'lucide-react';
import { api } from '../../services/api';
import { sendRoomMessage } from '../../services/sendRoomMessage';
import { buildForwardToast } from './forwardToast';
import { useRoomStore } from '../../stores/roomStore';
import { useConfirm } from '../../stores/confirmStore';
import type { Message, Room } from '../../types';
import './ForwardModal.css';
import { roomDisplayName, filterRoomsByName } from '../../utils/roomName';
import { withReason } from '../../utils/errorText';

interface ForwardModalProps {
  message: Message;
  onClose: () => void;
}

/**
 * #166 メッセージ転送モーダル
 * 現在のルームを除外し、他ルームを検索・選択して転送する（MVP: テキスト・単一ルーム・コメント無し）
 * 転送後はその場に留まり、トーストで通知（転送先へのリンク付き）
 */
function ForwardModal({ message, onClose }: ForwardModalProps) {
  const navigate = useNavigate();
  const { rooms, fetchRooms } = useRoomStore();
  const confirm = useConfirm();
  const [search, setSearch] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (rooms.length === 0) fetchRooms();
    setTimeout(() => inputRef.current?.focus(), 100);
  }, []);

  // トーストを表示するヘルパー（body 直下に3秒表示）
  const showToast = (targetRoom: Room) => {
    const name = roomDisplayName(targetRoom);
    const toast = buildForwardToast(name, () => {
      navigate(`/rooms/${targetRoom.id}`);
      toast.remove();
    });
    document.body.appendChild(toast);
    setTimeout(() => toast.classList.add('forward-toast-show'), 10);
    setTimeout(() => {
      toast.classList.remove('forward-toast-show');
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  };

  // 現在のルームを除外し、名前で絞る (名前の出し方と絞り方は utils/roomName)
  const filteredRooms = filterRoomsByName(rooms.filter(r => r.id !== message.room_id), search);

  const handleSelect = async (targetRoom: Room) => {
    if (sending) return;
    const targetName = roomDisplayName(targetRoom);
    const ok = await confirm({
      body: `「${targetName}」にメッセージを転送しますか？`,
      okLabel: '転送',
    });
    if (!ok) return;

    setSending(true);
    setError('');
    try {
      if (message.type === 'text') {
        // text: socket で送る (切れていればつながり直すのを待つ、#537)。forwarded_from でリンク元を保持
        await sendRoomMessage({ roomId: targetRoom.id, content: message.content as string, forwardedFrom: message.id });
      } else {
        // image / video / file: 新 REST 経路 (= リンク方式、server 側で file_path 共有)
        await api.forwardMedia(targetRoom.id, message.id);
      }
      onClose();
      showToast(targetRoom);
    } catch (err) {
      setError(withReason('転送に失敗しました', err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="modal-overlay z-high" onClick={onClose}>
      <div className="modal-box forward-modal" onClick={e => e.stopPropagation()}>
        <h3>
          <Share2 size={16} style={{ verticalAlign: 'middle', marginRight: 4 }} />
          転送先を選択
        </h3>

        <div className="forward-search-row">
          <Search size={16} className="forward-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="forward-search-input"
            placeholder="ルーム名で検索..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>

        {error && <div className="forward-error">{error}</div>}

        <div className="forward-room-list">
          {filteredRooms.length === 0 ? (
            <div className="forward-empty">転送先のルームがありません</div>
          ) : (
            filteredRooms.map(r => {
              const name = roomDisplayName(r);
              return (
                <button
                  key={r.id}
                  className="forward-room-item"
                  onClick={() => handleSelect(r)}
                  disabled={sending}
                >
                  <span className="forward-room-name">{name}</span>
                  <span className={`forward-room-type badge ${r.type}`}>{r.type === 'direct' ? 'DM' : 'グループ'}</span>
                </button>
              );
            })
          )}
        </div>

        <div className="forward-actions">
          <button className="forward-cancel-btn" onClick={onClose} disabled={sending}>
            キャンセル
          </button>
        </div>
      </div>
    </div>
  );
}

export default ForwardModal;
