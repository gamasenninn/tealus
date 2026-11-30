import { useState, useEffect, useRef } from 'react';
import Markdown from 'react-markdown';
import { MARKDOWN_PLUGINS } from '../../utils/markdownPlugins';
import { api } from '../../services/api';
import { getSocket } from '../../services/socket';
import { isAttending, onAttentionChange } from '../../services/attention';
import BottomNav from '../common/BottomNav';
import type { Message, MediaItem, PortalLink } from '../../types';
import { usePortalPassUrl } from '../../hooks/useAppPassUrl';
import './HomePage.css';
import { isWebUrl } from '../../utils/webUrl';

// お知らせ API は is_unread を、media は file_path を返す (types.ts には未定義)
type AnnouncementMessage = Omit<Message, 'media'> & {
  is_unread?: boolean;
  media?: Array<MediaItem & { file_path?: string }>;
};

interface HomeTab {
  id: string;
  label: string;
  url?: string;
}

function HomePage() {
  const [activeTab, setActiveTab] = useState('announcements');
  const [announcements, setAnnouncements] = useState<AnnouncementMessage[]>([]);
  const [portalLinks, setPortalLinks] = useState<PortalLink[]>([]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  // ★ お知らせの読み込みの失敗を「お知らせはありません」と分ける (2026-10-23 小野さん判断)
  const [loadError, setLoadError] = useState<string | null>(null);
  // Portal iframe load 状態 ('loading' | 'loaded' | 'timeout')
  // X-Frame-Options block 時は load event がまだ発火するため timeout 検出だけでは
  // 不十分。常時表示の「新タブで開く」 button と組み合わせて user の動線確保。
  const [iframeState, setIframeState] = useState<'loading' | 'loaded' | 'timeout'>('loading');
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  /** お知らせの出ている部屋 (新着で取り直すかの判定) */
  const announcementRoomIds = useRef<Set<string>>(new Set());
  const pendingRead = useRef<Map<string, string>>(new Map());   // 使っていない間に溜めた未読のお知らせ (id → 部屋)
  const iframeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // #607 「通行証を添える」が付いたタブは、通行証つきの入口 URL で開く (docs/11 §5.4)
  const activePortal = portalLinks.find((p) => `portal-${p.id}` === activeTab);
  const portalSrc = usePortalPassUrl(activePortal, activeTab.startsWith('portal-'));

  useEffect(() => {
    loadAnnouncements();
    loadPortalLinks();
  }, []);

  // 使っていない間に溜めたお知らせ (id → 部屋) を、使い始めたら既読にする
  useEffect(() => onAttentionChange((attending) => { if (attending) flushPendingRead(); }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);

  // ★ 開いたままでも取り直す (2026-10-30 小野さん判断 11)。以前は開いたときの 1 回だけで、開いている間・
  //   通信が戻ったあとに来たお知らせは、開き直すまで出なかった。続けて来た知らせは 1 回にまとめる
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; loadAnnouncements(); }, 500);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    const socket = getSocket();
    socket?.on('connect', refresh);
    socket?.on('message:published', refresh);
    // ★ 新着はお知らせの部屋のものだけ (どの部屋の新着でも取りに行くと、無線などの便のたびに引くことになる)
    const onNew = (m: { room_id?: string } | null) => { if (m?.room_id && announcementRoomIds.current.has(m.room_id)) refresh(); };
    socket?.on('message:new', onNew);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      socket?.off('connect', refresh);
      socket?.off('message:published', refresh);
      socket?.off('message:new', onNew);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // activeTab が portal-* に切り替わった時、iframe load の watch を仕掛ける
  useEffect(() => {
    if (activeTab.startsWith('portal-')) {
      startIframeLoadWatch();
    }
    return () => {
      if (iframeTimeoutRef.current) {
        clearTimeout(iframeTimeoutRef.current);
        iframeTimeoutRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, portalSrc]);  // ★ #607 通行証を取ってから src が変わるので、そこで測り直す

  const startIframeLoadWatch = () => {
    setIframeState('loading');
    if (iframeTimeoutRef.current) clearTimeout(iframeTimeoutRef.current);
    iframeTimeoutRef.current = setTimeout(() => {
      setIframeState((s) => (s === 'loading' ? 'timeout' : s));
    }, 5000);
  };

  const handleIframeLoad = () => {
    // ★ #607 通行証を待つ間の about:blank の読み込みで「読めた」にしない
    if (portalSrc === 'about:blank') return;
    setIframeState('loaded');
    if (iframeTimeoutRef.current) {
      clearTimeout(iframeTimeoutRef.current);
      iframeTimeoutRef.current = null;
    }
  };

  const loadPortalLinks = async () => {
    try {
      const data = await api.getPortalLinks();
      setPortalLinks(data.links || []);
    } catch (err) {
      console.error('Load portal links error:', err);
    }
  };

  const flushPendingRead = () => {
    if (pendingRead.current.size === 0) return;
    // ルームごとにグループ化してmarkRead
    const byRoom: Record<string, string[]> = {};
    pendingRead.current.forEach((roomId, id) => { (byRoom[roomId] ||= []).push(id); });
    pendingRead.current.clear();
    Object.entries(byRoom).forEach(([roomId, ids]) => {
      api.markRead(roomId, ids).catch(() => {});
    });
  };

  const loadAnnouncements = async () => {
    try {
      setLoadError(null);
      const data = await api.getAnnouncements();
      setAnnouncements((data.messages || []) as AnnouncementMessage[]);
      announcementRoomIds.current = new Set(((data.messages || []) as AnnouncementMessage[]).map((m) => m.room_id));

      // 未読メッセージを既読にする
      // ★ 改善ループ 100 (2026-11-23): 人が使っていない窓では既読にせず、使い始めたときにまとめて既読にする
      //   (#651 と同じ。ホームを出したままの 2 枚目の画面や裏のタブが、届いたお知らせを 500ms 後に既読にしていた)
      const unreadMsgs = ((data.messages || []) as AnnouncementMessage[]).filter(m => m.is_unread);
      unreadMsgs.forEach(m => pendingRead.current.set(m.id, m.room_id));
      if (isAttending()) flushPendingRead();
    } catch (err) {
      console.error('Load announcements error:', err);
      setLoadError(err instanceof Error ? err.message : '原因不明');
    } finally {
      setLoading(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const parseTitle = (content: string): { title: string | null; body: string } => {
    if (!content) return { title: null, body: content };
    const lines = content.split('\n');
    const firstLine = lines[0].trim();
    if (firstLine.startsWith('#')) {
      const title = firstLine.replace(/^#+\s*/, '');
      const body = lines.slice(1).join('\n').trim();
      return { title, body };
    }
    return { title: null, body: content };
  };

  const formatDate = (dateStr: string) => {
    const d = new Date(dateStr);
    // ★ 改善ループ 144: お知らせは古いものも残るので、今年でなければ年も出す (検索結果と同じ)
    const year = d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined;
    return d.toLocaleDateString('ja-JP', { year, month: 'long', day: 'numeric' });
  };

  const tabs: HomeTab[] = [
    { id: 'announcements', label: 'お知らせ' },
    ...portalLinks.map(p => ({ id: `portal-${p.id}`, label: p.title, url: p.url })),
  ];

  return (
    <div className="home-container">
      <header className="home-header">
        <h1>ホーム</h1>
      </header>

      <div className="home-tabs">
        {tabs.map(tab => (
          <button
            key={tab.id}
            className={`home-tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => {
              if (activeTab === tab.id && tab.url && iframeRef.current) {
                // アクティブなポータルタブを再タップ → iframe リロード
                try { iframeRef.current.contentWindow!.location.reload(); } catch (e) {
                  // クロスオリジンの場合はsrc再設定でリロード
                  iframeRef.current.src = iframeRef.current.src;
                }
                startIframeLoadWatch();
              } else {
                setActiveTab(tab.id);
              }
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="home-content">
        {activeTab === 'announcements' && (
          <>
            {loading ? (
              <div className="home-empty">読み込み中...</div>
            ) : loadError ? (
              <div className="home-empty" role="alert">読み込めませんでした: {loadError}</div>
            ) : announcements.length === 0 ? (
              <div className="home-empty">お知らせはありません</div>
            ) : (
              announcements.map(msg => {
                // 音声メッセージは文字起こしテキストを使用
                const displayContent = msg.content || msg.transcription?.formatted_text || msg.transcription?.raw_text || '';
                const { title, body } = parseTitle(displayContent);
                const isExpanded = expandedIds.has(msg.id);
                const isLong = body && body.length > 150;

                return (
                  <div key={msg.id} className="announcement-card">
                    {(title || msg.is_unread) && (
                      <div className="announcement-header">
                        {msg.is_unread && <span className="announcement-unread-dot" />}
                        {title && <h2 className="announcement-title">{title}</h2>}
                      </div>
                    )}

                    {body && (
                      <div className={`announcement-body md-body ${!isExpanded && isLong ? 'collapsed' : ''}`}>
                        <Markdown remarkPlugins={MARKDOWN_PLUGINS}>{isExpanded || !isLong ? body : body.slice(0, 150) + '...'}</Markdown>
                      </div>
                    )}

                    {isLong && (
                      <button className="announcement-expand" onClick={() => toggleExpand(msg.id)}>
                        {isExpanded ? '閉じる' : 'もっと見る'}
                      </button>
                    )}

                    {msg.media && msg.media.length > 0 && (
                      <div className="announcement-media">
                        {msg.media.map(m => {
                          if (m.mime_type?.startsWith('image/')) {
                            return <img key={m.id} src={`/media/${m.file_path}`} alt="" className="announcement-image" />;
                          }
                          if (m.mime_type?.startsWith('video/')) {
                            return <video key={m.id} src={`/media/${m.file_path}`} controls className="announcement-video" />;
                          }
                          if (m.mime_type?.startsWith('audio/')) {
                            return <audio key={m.id} src={`/media/${m.file_path}`} controls className="announcement-audio" />;
                          }
                          return (
                            <a key={m.id} href={`/media/${m.file_path}`} target="_blank" rel="noopener noreferrer" className="announcement-file">
                              {m.file_name || 'ファイル'}
                            </a>
                          );
                        })}
                      </div>
                    )}

                    <div className="announcement-footer">
                      <span>{msg.sender_display_name}</span>
                      <span>{formatDate(msg.created_at)}</span>
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}

        {activeTab.startsWith('portal-') && (() => {
          const portal = tabs.find(t => t.id === activeTab);
          return (
            <div className="home-iframe-wrapper">
              <iframe
                ref={iframeRef}
                className="home-iframe"
                src={portalSrc}
                title={portal?.label}
                allow="microphone; camera; autoplay; fullscreen"
                onLoad={handleIframeLoad}
              />
              {isWebUrl(portal?.url) && (
                <a
                  href={portal.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="home-iframe-open-external"
                  title="新タブで開く"
                  aria-label="新タブで開く"
                >
                  ↗
                </a>
              )}
              {iframeState === 'loading' && (
                <div className="home-iframe-overlay loading">
                  <div className="home-iframe-spinner" />
                  <p>読み込み中...</p>
                </div>
              )}
              {iframeState === 'timeout' && (
                <div className="home-iframe-overlay timeout">
                  <p className="home-iframe-overlay-title">読み込みに時間がかかっています</p>
                  <p className="home-iframe-overlay-msg">
                    サイトが埋め込み表示を許可していない可能性があります。新タブで開いてみてください。
                  </p>
                  {isWebUrl(portal?.url) && (
                    <a
                      href={portal.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="home-iframe-overlay-button"
                    >
                      新タブで開く
                    </a>
                  )}
                  <button
                    className="home-iframe-overlay-dismiss"
                    onClick={() => setIframeState('loaded')}
                  >
                    閉じる
                  </button>
                </div>
              )}
            </div>
          );
        })()}
      </div>

      <BottomNav />
    </div>
  );
}

export default HomePage;
