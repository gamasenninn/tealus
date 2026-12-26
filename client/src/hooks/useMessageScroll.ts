import { useRef, useEffect, useCallback } from 'react';
import type { RefObject } from 'react';
import { useAuthStore } from '../stores/authStore';
import { useMessageStore } from '../stores/messageStore';
import { useRoomStore } from '../stores/roomStore';
import { getSocket } from '../services/socket';
import { api } from '../services/api';
import { isAttending, onAttentionChange } from '../services/attention';
import { SCROLL_NEAR_BOTTOM, INITIAL_SCROLL_DELAY } from '../constants/ui';
import { scrollContainerTo } from '../utils/scrollWithin';
import { isInlineEditing, discardIfDeletedInList } from '../stores/inlineEditStore';
import { notify } from '../stores/confirmStore';

export interface UseMessageScrollResult {
  messagesEndRef: RefObject<HTMLDivElement | null>;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  loadMoreSentinelRef: RefObject<HTMLDivElement | null>;
  handleScroll: () => void;
}

/**
 * Manages scroll behavior, pagination, and auto-scroll.
 */
export function useMessageScroll(roomId: string): UseMessageScrollResult {
  const { user } = useAuthStore();
  const { messages, isStale, loadMore, hasMore, hasNewer, loadNewer, fetchMessages, trimToLatest } = useMessageStore();
  // ★ #511 最新まで読み終えていないか。イベントの中でも今の値を読むので ref に写す
  const hasNewerRef = useRef(hasNewer);
  hasNewerRef.current = hasNewer;
  const isStaleRef = useRef(isStale);
  isStaleRef.current = isStale;
  const isLoadingNewer = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const isInitialLoad = useRef(true);
  const isLoadingMore = useRef(false);
  // ★ #506 最下部にいるか (スクロールのたびに記録)。開いたときは一番下へ動かすので最下部から始まる
  const atBottom = useRef(true);
  // ★ #700 入れ物の load の見張りは入れ物ごとに 1 回だけ付く (部屋を替えても同じ入れ物) ので、部屋は ref で今の値を読む
  const roomIdRef = useRef(roomId);
  roomIdRef.current = roomId;

  /**
   * #506 一番下へ「一度に」合わせる。★ 滑らかなスクロール (scrollIntoView smooth) は裏のタブでは動かず、
   *   監視中 (ウィンドウが他の後ろ) に短い便でも取り残されていた
   */
  const pinToBottom = () => {
    const c = messagesContainerRef.current;
    if (c) c.scrollTop = c.scrollHeight;
  };

  // ★ #506 画像などが遅れて読み込まれて背が伸びたら、最下部にいる間は合わせ直す。
  //   画像の load は上へ伝わらないので、入れ物で捕まえる (capture)
  const loadListenerOn = useRef<HTMLElement | null>(null);
  const ensureLoadListener = () => {
    const c = messagesContainerRef.current;
    if (!c || loadListenerOn.current === c) return;
    // ★ #700 吹き出しの中で直している間は、自動で下へ合わせない (docs/tealus_voice_ui_wireframe.md §7.1 約束 4)
    c.addEventListener('load', () => { if (atBottom.current && !isInlineEditing(roomIdRef.current)) pinToBottom(); }, true);
    loadListenerOn.current = c;
  };

  // Reset on room change
  useEffect(() => {
    isInitialLoad.current = true;
    atBottom.current = true;   // #506 開いたら一番下から始まる

    const handleScrollBottom = async (e: Event) => {
      // ★ #511 日付・引用へ飛んで最新まで読み終えていなければ、最新を読み直してから一番下へ
      //   (送った投稿・届いた新着は、読み直した中に入る)
      if (hasNewerRef.current) {
        await fetchMessages(roomId);
        atBottom.current = true;
        setTimeout(pinToBottom, 100);
        return;
      }
      // ★ #507 マルチトークの「すべて最下部へ」は instant: 一度に合わせ、最下部にいる記録も戻す (その後の新着も追いかける)。
      //   送信後の合図 (instant なし) は今までどおり滑らか
      if ((e as CustomEvent<{ instant?: boolean }>).detail?.instant) {
        atBottom.current = true;
        pinToBottom();
        return;
      }
      // ★ scrollIntoView を使わない。先祖の入れ物も動かし、マルチトークでは親の画面のパネルの上端が切れていた (2026-10-06)
      setTimeout(() => {
        const c = messagesContainerRef.current;
        if (c) scrollContainerTo(c, c.scrollHeight, 'smooth');
      }, 100);
    };
    window.addEventListener('scroll:bottom', handleScrollBottom);

    return () => {
      sessionStorage.removeItem(`scrollPos:${roomId}`);
      window.removeEventListener('scroll:bottom', handleScrollBottom);
    };
  }, [roomId]);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (messages.length === 0) return;

    // ★ #600 前に開いたときの中身を出している間は、まだ「開いた直後」。一番下に置くだけで、既読にも
    //   上への読み足しにも進まない (離れている間の新着が入っていない)。取り直しが届いたら下の処理に進む
    if (isInitialLoad.current && isStale) {
      setTimeout(pinToBottom, INITIAL_SCROLL_DELAY);
      return;
    }

    if (isInitialLoad.current) {
      const savedScrollTop = sessionStorage.getItem(`scrollPos:${roomId}`);

      if (savedScrollTop !== null) {
        setTimeout(() => {
          const container = messagesContainerRef.current;
          if (container) {
            container.scrollTop = parseInt(savedScrollTop);
            // #506 復元した位置で「最下部にいるか」を判定し直す
            atBottom.current = container.scrollHeight - container.scrollTop - container.clientHeight < SCROLL_NEAR_BOTTOM;
          }
          markReadWhenVisible();
        }, INITIAL_SCROLL_DELAY);
        sessionStorage.removeItem(`scrollPos:${roomId}`);
      } else {
        setTimeout(() => {
          // ★ scrollIntoView を使わない (上と同じ理由)。
          // ★ #600 監査 C: 前の中身を上へ読んでいる途中に取り直しが届いたら引き戻さない (開いた直後は atBottom が true)
          if (atBottom.current) pinToBottom();
          markReadWhenVisible();
        }, INITIAL_SCROLL_DELAY);
      }
      isInitialLoad.current = false;
    } else {
      // ★ #506 「最下部にいるか」は新着が来る前の記録 (atBottom) で判定する。
      //   以前は新着を描いたあとに「下端から 100px 以内か」を測っていたので、新着の高さが 100px を超えると
      //   「最下部にいない」になり、長い便ほど埋もれた (本番で 218px の便が 222px 取り残された)
      // ★ #511 最新まで読み終えていない間 (と読み足しの直後) は追いかけない。追いかけると読み足すたびに下へ飛ばされ、最新まで一気に流れる
      if (atBottom.current && !hasNewerRef.current && !isLoadingNewer.current) {
        // ★ #700 直している間は下へ合わせることだけ止める (既読と 300 件への切り詰めは止めない、§7.1 約束 4)
        if (!isInlineEditing(roomId)) pinToBottom();
        // ★ 12-13 フォーム 3: 一番下を見ている間は新しい 300 件だけ残す (上の古い分は見えていないので、位置は動かない)
        trimToLatest();
        // #474 裏にある間は既読にしない (その間の分は useSocketSync が溜めて、画面に戻ったときに既読にする)
        // ★ 2026-11-23 人が使っていない (窓が選ばれていない・3 分触っていない) 間も同じ (services/attention.ts)
        // ★ 改善ループ 99: 使っていないときは「待ち」を立てる。表に戻った・つなぎ直したときの取り直しで入った便は
        //   useSocketSync が溜めないので、立てないと使い始めても未読が残る
        markReadWhenVisible();
      }
    }
    // ★ #600 isStale も見る: 取り直しが同じ件数 (20 → 20) で届くと、件数だけでは届いたことに気づけない
  }, [messages.length, isStale]);

  // ★ #506 最下部にいる間は、投稿の中身が変わって (リンクのプレビューなど) 背が伸びても合わせ直す
  useEffect(() => {
    // ★ #700 直していた便が、知らせの届かない間に削除されていたら捨てて知らせる (§7.1 約束 5)
    if (discardIfDeletedInList(roomId, messages)) void notify('直していた音声メッセージが削除されていたので、直しを閉じました');
    ensureLoadListener();
    if (!isInitialLoad.current && atBottom.current && !hasNewerRef.current && !isLoadingNewer.current && !isInlineEditing(roomId)) pinToBottom();
  }, [messages]);

  // IntersectionObserver for loading older messages
  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const container = messagesContainerRef.current;
    if (!sentinel || !container) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasMore && !isLoadingMore.current && !isInitialLoad.current) {
          isLoadingMore.current = true;
          const prevScrollHeight = container.scrollHeight;

          loadMore(roomId).then(() => {
            setTimeout(() => {
              const newScrollHeight = container.scrollHeight;
              container.scrollTop = newScrollHeight - prevScrollHeight;
              isLoadingMore.current = false;
            }, 150);
          }).catch(() => { isLoadingMore.current = false; });
        }
      },
      { root: container, rootMargin: '100px 0px 0px 0px' }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [roomId, hasMore]);

  const markVisibleAsRead = useCallback(() => {
    // ★ 改善ループ 142 (承認 6): 送るのは一番新しい他の人の投稿 1 件だけ (messages は古い順)。
    //   既読は部屋ごとの位置 1 つなので、それで足りる。以前は読み込んだ全部を送り、本体が全部を数えて
    //   新着のたびに部屋じゅうへ配っていた (配る範囲は本体が既読の位置から決める)
    // ★ 改善ループ 143: findLast は iOS 15.4 / Chrome 97 より前に無い (ビルドに補いが無い)。後ろから回す
    let newest: (typeof messages)[number] | undefined;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].sender_id !== user!.id) { newest = messages[i]; break; }
    if (newest) {
      api.markRead(roomId, [newest.id]).then(() => {
        // mark-read 後に room list を再 fetch → App Badge を即更新 (badge spike、5/12)
        // ★ つながっていれば取り直さない (改善ループ 37)。本体の unread:changed がこのタブにも届き、そちらで取り直す
        //   (タブどうしでも分け合う)。ここでも取ると、既読 1 回でこのタブが 2 本取っていた
        if (!getSocket()?.connected) useRoomStore.getState().fetchRooms();
      }).catch(() => {});
      // ★ socket では送らない (REST の既読が「既読 N」を配る。2 回配っていた、2026-10-30)
    }
  }, [messages, roomId, user]);

  // #474 の残り: 部屋を開いたときの既読も、画面が裏にあるなら見えるようになるまで待つ。
  //   裏のタブが自分で読み込み直したとき (新しい版への更新など) に、開いた部屋をまとめて既読にしていた
  const readDeferred = useRef(false);
  const markRef = useRef(markVisibleAsRead);
  markRef.current = markVisibleAsRead;
  const markReadWhenVisible = () => {
    if (isAttending()) markRef.current();
    else readDeferred.current = true;
  };
  useEffect(() => {
    const stop = onAttentionChange((attending) => {
      if (attending && readDeferred.current) {
        readDeferred.current = false;
        markRef.current();
      }
    });
    return () => {
      stop();
      readDeferred.current = false;   // 部屋を切り替えたら、前の部屋の「待ち」は持ち越さない
    };
  }, [roomId]);

  const handleScroll = () => {
    const container = messagesContainerRef.current;
    if (!container) return;
    // ★ #600 前の中身を出している間の位置は残さない (取り直しが届いたときに「戻す位置」と取り違え、一番下へ行かなくなる)
    if (!isStaleRef.current) sessionStorage.setItem(`scrollPos:${roomId}`, String(container.scrollTop));
    // ★ #506 新着が来る前の「最下部にいるか」を覚えておく (判定の幅は今までと同じ 100px)
    atBottom.current = container.scrollHeight - container.scrollTop - container.clientHeight < SCROLL_NEAR_BOTTOM;
    ensureLoadListener();
    // ★ #511 下端に近づいたら新しい方を読み足す (上の loadMore と対)。
    //   目印の監視 (IntersectionObserver) にしないのは、読み足した直後に目印が見えたままだと次の合図が来ず、また止まるため
    if (hasNewerRef.current && atBottom.current && !isLoadingNewer.current && !isInitialLoad.current) {
      isLoadingNewer.current = true;
      loadNewer(roomId).finally(() => {
        // 描き終わるまで待ってから外す (外すのが早いと、増えた分の描画で一番下へ追いかけてしまう)
        setTimeout(() => { isLoadingNewer.current = false; }, 150);
      });
    }
  };

  return { messagesEndRef, messagesContainerRef, loadMoreSentinelRef, handleScroll };
}
