import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api } from '../../services/api';
import ImageViewer from './ImageViewer';
import { ArrowLeft } from 'lucide-react';
import type { Tag } from '../../types';
import './MediaGallery.css';
import { errorText } from '../../utils/errorText';
import GalleryBulkBar from './GalleryBulkBar';
import { useAuthStore } from '../../stores/authStore';
import type { BulkItem } from '../../utils/bulkForward';
import '../chat/ForwardModal.css';

// gallery API はフラットな media 行 (api.ts MediaGalleryResponse.media と整合)
interface GalleryMediaItem {
  id?: string;
  mime_type?: string | null;
  file_path?: string;
  thumbnail_path?: string | null;
  file_name?: string | null;
  message_created_at?: string;
  message_id?: string;
  sender_id?: string;
  /** 投稿の種類 (本体が 12-06 から返す。前の本体では無い) */
  message_type?: string;
}

/**
 * まとめて転送・移すことができる投稿か (改善ループ 154)。転送の口が受けるのは 画像・動画・ファイル だけで、音声は断られる。
 * 以前は音声も選べて、古い順に進んだ途中の音声で止まり、残りが送られなかった。種類が分からない (前の本体) ときは中身の型で見る
 */
export function canBulkForward(m: { message_type?: string; mime_type?: string | null }): boolean {
  if (m.message_type) return m.message_type === 'image' || m.message_type === 'video' || m.message_type === 'file';
  return !m.mime_type?.startsWith('audio/');
}

interface ViewerState {
  images: Array<{ file_path?: string; thumbnail_path?: string | null; file_name?: string | null }>;
  index: number;
}

function MediaGallery() {
  const { roomId } = useParams() as { roomId: string };
  const navigate = useNavigate();
  const [media, setMedia] = useState<GalleryMediaItem[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // ★ 読み込みの失敗を「まだありません」と分ける (2026-10-23 小野さん判断)
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [viewerState, setViewerState] = useState<ViewerState | null>(null);
  const [videoPlayer, setVideoPlayer] = useState<GalleryMediaItem | null>(null);
  const [roomName, setRoomName] = useState('');
  // ★ 12-05 小野さん判断: 「選ぶ」で何件も選び、まとめて別の部屋へ転送する・移す (中身は utils/bulkForward.ts)。
  //   単位は投稿。1 つの投稿に何枚も入っている束は、どれか 1 枚を押すと全部に印が付く
  const myId = useAuthStore((s) => s.user?.id);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkResult, setBulkResult] = useState<string | null>(null);
  const toggleSelected = (messageId: string | undefined) => {
    if (!messageId) return;
    setBulkResult(null);
    setSelected((cur) => { const n = new Set(cur); if (n.has(messageId)) n.delete(messageId); else n.add(messageId); return n; });
  };
  const stopSelecting = () => { setSelecting(false); setSelected(new Set()); };
  const selectedItems: BulkItem[] = media
    .filter((m) => m.message_id && selected.has(m.message_id))
    .map((m) => ({ messageId: m.message_id as string, createdAt: m.message_created_at ?? '', own: !!myId && m.sender_id === myId }));

  // ★ 2026-09-27 (#461 と同じ形): 応答を返ってきた順に入れていたので、タグ・種類を切り替えた直後に
  //   切り替える前の遅い応答が届くと、違う条件の写真で上書きした。最新の要求の応答だけを反映する
  const reqSeqRef = useRef(0);

  const loadMedia = useCallback(async (offset = 0, append = false) => {
    const seq = ++reqSeqRef.current;
    try {
      setLoading(true);
      setLoadError(null);
      const res = await api.getMediaGallery(roomId, {
        tag: selectedTag ?? undefined,
        category: selectedCategory ?? undefined,
        offset,
        limit: 30,
      });
      if (seq !== reqSeqRef.current) return;   // ★ もっと新しい要求が出ている
      setMedia(prev => append ? [...prev, ...res.media] : res.media);
      setHasMore(!!res.has_more);
    } catch (err) {
      console.error('Gallery load error:', err);
      // ★ 前の条件の写真を残すと、失敗の表示の下に別の条件の写真が並ぶ (改善ループ 14 回目)
      if (seq === reqSeqRef.current) { setLoadError(errorText(err)); if (!append) setMedia([]); }
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [roomId, selectedTag, selectedCategory]);

  useEffect(() => {
    loadMedia();
  }, [loadMedia]);

  useEffect(() => {
    const loadTags = async () => {
      try {
        const [tagsRes, roomRes] = await Promise.all([
          api.getRoomTags(roomId),
          api.getRoom(roomId),
        ]);
        setTags(tagsRes.tags);
        setRoomName(roomRes.room?.name || 'DM');
      } catch (err) {
        console.error('Tags load error:', err);
      }
    };
    loadTags();
  }, [roomId]);

  const loadMore = () => {
    if (!loading && hasMore) {
      loadMedia(media.length, true);
    }
  };

  const images = media.filter(m => m.mime_type?.startsWith('image/'));

  const handleImageClick = (index: number) => {
    const imageItems = images.map(m => ({
      file_path: m.file_path,
      thumbnail_path: m.thumbnail_path,
      file_name: m.file_name,
    }));
    setViewerState({ images: imageItems, index });
  };

  const getDocIcon = (fileName: string | null | undefined) => {
    const ext = ((fileName || '').split('.').pop() as string).toLowerCase();
    const icons: Record<string, string> = {
      pdf: '📄', doc: '📝', docx: '📝',
      xls: '📊', xlsx: '📊', csv: '📊',
      ppt: '📑', pptx: '📑',
      txt: '📋', md: '📋', rtf: '📋',
      zip: '📦', rar: '📦', '7z': '📦',
      json: '🔧', xml: '🔧', yaml: '🔧', yml: '🔧',
    };
    return icons[ext] || '📎';
  };

  const getDocExt = (fileName: string | null | undefined) => {
    const ext = ((fileName || '').split('.').pop() as string).toUpperCase();
    return ext || '';
  };

  const formatDate = (dateStr: string | undefined) => {
    return new Date(dateStr as string).toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  return (
    <div className={selecting ? 'gallery-container selecting' : 'gallery-container'}>
      <header className="gallery-header">
        <button className="icon-button" onClick={() => navigate(-1)}><ArrowLeft size={22} /></button>
        <h1>{roomName} — ファイル</h1>
        <button className="gallery-select-toggle" onClick={() => (selecting ? stopSelecting() : (setBulkResult(null), setSelecting(true)))}>{selecting ? 'やめる' : '選ぶ'}</button>
      </header>

      {bulkResult && <div className="gallery-bulk-result" role="status">{bulkResult}</div>}

      <div className="gallery-category-filter">
        {[
          { key: null, label: 'すべて' },
          { key: 'image', label: '画像' },
          { key: 'video', label: '動画' },
          { key: 'audio', label: '音声' },
          { key: 'document', label: 'ドキュメント' },
        ].map(cat => (
          <button
            key={cat.key || 'all'}
            className={`gallery-category-chip ${selectedCategory === cat.key ? 'active' : ''}`}
            onClick={() => setSelectedCategory(cat.key)}
          >{cat.label}</button>
        ))}
      </div>

      {tags.length > 0 && (
        <div className="gallery-tag-filter">
          {tags.map(tag => (
            <button
              key={tag.id}
              className={`gallery-tag-chip ${selectedTag === tag.id ? 'active' : ''}`}
              onClick={() => setSelectedTag(selectedTag === tag.id ? null : tag.id)}
            >
              #{tag.name}
              <span className="gallery-tag-count">{tag.usage_count}</span>
            </button>
          ))}
        </div>
      )}

      {!loading && loadError && (
        <div className="gallery-empty" role="alert">読み込めませんでした: {loadError}</div>
      )}

      {!loading && !loadError && media.length === 0 && (
        <div className="gallery-empty">
          {selectedTag ? 'このタグのメディアはありません' : 'メディアはまだありません'}
        </div>
      )}

      <div className="gallery-grid">
        {media.map((item, index) => {
          const isImage = item.mime_type?.startsWith('image/');
          const isVideo = item.mime_type?.startsWith('video/');
          const isAudio = item.mime_type?.startsWith('audio/');
          const imageIndex = isImage ? images.indexOf(item) : -1;

          return (
            <div
              key={item.id || index}
              className={!selecting ? 'gallery-item' : !canBulkForward(item) ? 'gallery-item unselectable' : item.message_id && selected.has(item.message_id) ? 'gallery-item selected' : 'gallery-item'}
              aria-pressed={selecting ? !!(item.message_id && selected.has(item.message_id)) : undefined}
              onClick={() => {
                if (selecting) {
                  if (!canBulkForward(item)) setBulkResult(item.mime_type?.startsWith('audio/') || item.message_type === 'voice' ? '音声は、まとめて転送・移すことができません。' : 'この種類は、まとめて転送・移すことができません。');
                  else toggleSelected(item.message_id);
                  return;
                }   // 選んでいる間は、開かずに印を付け外しする
                if (isImage) handleImageClick(imageIndex);
                else if (isVideo) setVideoPlayer(item);
                else if (isAudio) setVideoPlayer(item);
                else window.open(`/media/${item.file_path}`, '_blank');
              }}
            >
              {isImage ? (
                <img
                  src={`/media/${item.thumbnail_path || item.file_path}`}
                  alt={item.file_name || undefined}
                  loading="lazy"
                />
              ) : isVideo ? (
                item.thumbnail_path ? (
                  <div className="gallery-video-thumb has-thumb">
                    <img
                      src={`/media/${item.thumbnail_path}`}
                      alt={item.file_name || undefined}
                      loading="lazy"
                    />
                    <span className="gallery-play-icon">▶</span>
                  </div>
                ) : (
                  <div className="gallery-video-thumb">
                    <span>🎬</span>
                    <span className="gallery-file-label">{item.file_name}</span>
                  </div>
                )
              ) : isAudio ? (
                <div className="gallery-file-thumb">
                  <span>🎵</span>
                  <span className="gallery-file-label">{item.file_name}</span>
                </div>
              ) : (
                <div className="gallery-file-thumb">
                  <span>{getDocIcon(item.file_name)}</span>
                  <span className="gallery-file-ext">{getDocExt(item.file_name)}</span>
                  <span className="gallery-file-label">{item.file_name}</span>
                </div>
              )}
              <div className="gallery-item-date">{formatDate(item.message_created_at)}</div>
            </div>
          );
        })}
      </div>

      {hasMore && (
        <div className="gallery-load-more">
          <button onClick={loadMore} disabled={loading}>
            {loading ? '読み込み中...' : 'もっと見る'}
          </button>
        </div>
      )}

      {selecting && (
        <GalleryBulkBar roomId={roomId} items={selectedItems} onStart={() => setBulkResult(null)}
          onDone={(text, result) => {
            setBulkResult(text);
            // ★ 改善ループ 154: 途中で止まったら、済んだ分だけ選択から外して選んだままにする (残りをもう一度流せる)。
            //   以前は選択が全部外れ、選び直して流すと済んだ分が二重に届いた
            if (result.error && result.doneIds.length < result.total) {
              setSelected((cur) => { const n = new Set(cur); for (const id of result.doneIds) n.delete(id); return n; });
            } else stopSelecting();
            void loadMedia(0);
          }} />
      )}

      {viewerState && (
        <ImageViewer
          images={viewerState.images}
          initialIndex={viewerState.index}
          onClose={() => setViewerState(null)}
        />
      )}

      {videoPlayer && (
        <div className="gallery-video-overlay" onClick={() => setVideoPlayer(null)}>
          <div className="gallery-video-player" onClick={e => e.stopPropagation()}>
            <button className="gallery-video-close" onClick={() => setVideoPlayer(null)}>✕</button>
            {videoPlayer.mime_type?.startsWith('audio/') ? (
              <audio
                src={`/media/${videoPlayer.file_path}`}
                controls
                autoPlay
                style={{ width: '100%', minWidth: '300px' }}
              />
            ) : (
              <video
                src={`/media/${videoPlayer.file_path}`}
                controls
                autoPlay
                style={{ maxWidth: '100%', maxHeight: '80vh' }}
              />
            )}
            <div className="gallery-video-actions">
              <a
                href={`/media/${videoPlayer.file_path}`}
                download={videoPlayer.file_name}
                target="_blank"
                rel="noopener"
                className="gallery-download-btn"
              >ダウンロードして再生</a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default MediaGallery;
