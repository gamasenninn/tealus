/**
 * メディア一覧で選んだ投稿を、まとめて別の部屋へ転送する・移す (2026-12-05 小野さん判断「案のまま」)。
 *
 * ★ 下の帯に「N 件を選択中」と「転送」「移す」。押すと送り先の部屋を選ぶ窓 → 確かめ → 古い順に 1 件ずつ。
 * ★ 中身 (順番・自分の投稿でないものは元を残す・途中で止まる) は utils/bulkForward.ts。本体は変えていない。
 */
import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../../services/api';
import { useRoomStore } from '../../stores/roomStore';
import { useConfirm } from '../../stores/confirmStore';
import { roomDisplayName, filterRoomsByName } from '../../utils/roomName';
import { runBulkForward, uniqueOldestFirst, bulkResultText, type BulkItem, type BulkResult } from '../../utils/bulkForward';
import type { Room } from '../../types';

interface GalleryBulkBarProps {
  roomId: string;
  /** 選んだ投稿 (同じ投稿が何回入っていてもよい) */
  items: BulkItem[];
  /** 送り始めた (前の結果の文を消すのに使う) */
  onStart?: () => void;
  /** 終わった (途中で止まったときも)。結果の文と、どこまで済んだかを渡す */
  onDone: (text: string, result: BulkResult) => void;
}

function GalleryBulkBar({ roomId, items, onStart, onDone }: GalleryBulkBarProps) {
  const { rooms, fetchRooms } = useRoomStore();
  const confirm = useConfirm();
  const [mode, setMode] = useState<'forward' | 'move' | null>(null);
  const [search, setSearch] = useState('');
  const [progress, setProgress] = useState<string | null>(null);

  const posts = useMemo(() => uniqueOldestFirst(items), [items]);
  const notOwn = posts.filter((p) => !p.own).length;

  useEffect(() => { if (mode && rooms.length === 0) void fetchRooms(); }, [mode, rooms.length, fetchRooms]);

  const pick = async (target: Room) => {
    if (!mode || progress !== null) return;
    const move = mode === 'move';
    const name = roomDisplayName(target);
    const body = move
      ? `${posts.length} 件を「${name}」へ移しますか? 転送したあと、元の投稿を消します。
タグとリアクションは、移した先には付きません。${notOwn > 0 ? `\n自分の投稿でない ${notOwn} 件は、転送だけして元を残します。` : ''}`
      : `${posts.length} 件を「${name}」へ転送しますか?`;
    if (!(await confirm({ body, okLabel: move ? '移す' : '転送', danger: move }))) return;
    onStart?.();
    setProgress(`0 / ${posts.length}`);
    const result = await runBulkForward(posts, move, {
      forward: (messageId) => api.forwardMedia(target.id, messageId),
      remove: (messageId) => api.deleteMessage(roomId, messageId),
      onProgress: (done, total) => setProgress(`${done} / ${total}`),
    });
    setProgress(null);
    setMode(null);
    onDone(bulkResultText(result, move, name), result);
  };

  const candidates = filterRoomsByName(rooms.filter((r) => r.id !== roomId), search);

  return (
    <>
      <div className="gallery-bulk-bar" role="toolbar" aria-label="選んだ投稿の操作">
        <span className="gallery-bulk-count">{posts.length} 件を選択中</span>
        <button onClick={() => setMode('forward')} disabled={posts.length === 0 || progress !== null}>転送</button>
        <button onClick={() => setMode('move')} disabled={posts.length === 0 || progress !== null}>移す</button>
        {progress !== null && <span className="gallery-bulk-progress" role="status">送っています {progress}</span>}
      </div>

      {mode && (
        <div className="modal-overlay z-high" onClick={() => progress === null && setMode(null)}>
          <div className="modal-box forward-modal" onClick={(e) => e.stopPropagation()}>
            {/* 送っている間は、窓の中にも進み具合 (帯は窓の後ろで暗く、止まったように見えた。改善ループ 154) */}
            <h3>{progress !== null ? `送っています ${progress}` : `${mode === 'move' ? '移す先' : '転送先'}を選択 (${posts.length} 件)`}</h3>
            <div className="forward-search-row">
              <Search size={16} className="forward-search-icon" />
              <input type="text" className="forward-search-input" placeholder="ルーム名で検索..." value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <div className="forward-room-list">
              {candidates.length === 0 ? (
                <div className="forward-empty">送り先のルームがありません</div>
              ) : candidates.map((r) => (
                <button key={r.id} className="forward-room-item" onClick={() => pick(r)} disabled={progress !== null}>
                  <span className="forward-room-name">{roomDisplayName(r)}</span>
                  <span className={`forward-room-type badge ${r.type}`}>{r.type === 'direct' ? 'DM' : 'グループ'}</span>
                </button>
              ))}
            </div>
            <div className="forward-actions">
              <button className="forward-cancel-btn" onClick={() => setMode(null)} disabled={progress !== null}>キャンセル</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export default GalleryBulkBar;
