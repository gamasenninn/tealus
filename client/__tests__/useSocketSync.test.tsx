/**
 * useSocketSync: 再接続時に一過性の「考え中」/「入力中」表示をリセットする回帰テスト。
 *
 * バグ: スマホがスリープ→socket 切断中に agent の idle / typing:stop を取りこぼすと、
 * 復帰(再接続)後も agentStatus/typingUsers が残り続ける（議事録が完成しても「考え中」が消えない）。
 * 修正: socket 'connect'(再接続) で ephemeral 表示をリセットする。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// --- 依存 mock（hook のロジックだけを検証するため最小化） ---
const store = {
  addMessage: vi.fn(), fetchMessages: vi.fn(), openRoom: vi.fn(), catchUp: vi.fn(() => Promise.resolve()), refreshRecent: vi.fn(() => Promise.resolve()), clearMessages: vi.fn(),
  updateMessageContent: vi.fn(), updateReadCount: vi.fn(), updateTranscription: vi.fn(),
  updateReactions: vi.fn(), updateLinkPreview: vi.fn(), markDeleted: vi.fn(),
  updatePublishStatus: vi.fn(), updateTags: vi.fn(), removeTag: vi.fn(),
};
vi.mock('../src/stores/messageStore', () => {
  const useMessageStore = () => store;
  (useMessageStore as unknown as { getState: () => typeof store }).getState = () => store;
  return { useMessageStore };
});
vi.mock('../src/stores/authStore', () => ({ useAuthStore: () => ({ user: { id: 'u1' } }) }));
const refreshRoom = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../src/stores/roomStore', () => {
  const useRoomStore = () => ({ selectRoom: vi.fn(), clearCurrentRoom: vi.fn() });
  (useRoomStore as unknown as { getState: () => unknown }).getState = () => ({ refreshRoom });
  return { useRoomStore };
});
// ★ 2026-11-23 既読と「見ている」は「人が使っているか」(services/attention.ts) で決める。ここでは画面の表裏と
//   att.using (窓が選ばれていて 3 分以内に触った、の代わり) で置き換える。attention 自身の判定は attention.test.ts
const att = vi.hoisted(() => ({ using: true, cbs: new Set<(a: boolean) => void>() }));
vi.mock('../src/services/attention', () => {
  const isAttending = () => document.visibilityState === 'visible' && att.using;
  return {
    isAttending,
    onAttentionChange: (cb: (a: boolean) => void) => {
      const onVis = () => cb(isAttending());
      document.addEventListener('visibilitychange', onVis);
      att.cbs.add(cb);
      return () => { document.removeEventListener('visibilitychange', onVis); att.cbs.delete(cb); };
    },
  };
});
const setUsing = (v: boolean) => { att.using = v; for (const cb of [...att.cbs]) cb(document.visibilityState === 'visible' && v); };
vi.mock('../src/services/api', () => ({ api: { markRead: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('../src/services/browserTts', () => ({ speakAuto: vi.fn() }));
vi.mock('../src/services/ttsAudioPlayer', () => ({ playTtsSrc: vi.fn(), ttsGeneration: () => 0 }));

// 記録型の fake socket
type Handler = (data?: unknown) => void;
const fakeSocket = {
  handlers: {} as Record<string, Handler>,
  on(e: string, h: Handler) { this.handlers[e] = h; },
  off(e: string) { delete this.handlers[e]; },
  emitted: [] as unknown[][],
  emit(...args: unknown[]) { this.emitted.push(args); },
  trigger(e: string, data?: unknown) { this.handlers[e]?.(data); },
};
const disconnectedAtMount = vi.hoisted(() => ({ value: false }));
const roomRefs = vi.hoisted(() => ({ joinRoom: vi.fn(), leaveRoom: vi.fn() }));
vi.mock('../src/services/socket', () => ({ getSocket: () => fakeSocket, isSocketDisconnectedAfterConnect: () => disconnectedAtMount.value, ...roomRefs, reportDeviceActive: vi.fn(), reportDeviceRelease: vi.fn() }));

import { useSocketSync } from '../src/hooks/useSocketSync';
import { playTtsSrc } from '../src/services/ttsAudioPlayer';
import { speakAuto } from '../src/services/browserTts';
import { holdAudio, releaseAudio } from '../src/utils/audioExclusive';
import { api } from '../src/services/api';

// #413 読み上げの取得は fetch で始まる。掴まれている間は**取りに行きもしない**ことを見る
globalThis.fetch = vi.fn(async () => ({
  ok: true, status: 200, blob: async () => new Blob(['x']),
})) as unknown as typeof fetch;
globalThis.URL.createObjectURL = vi.fn(() => 'blob:tts');
globalThis.URL.revokeObjectURL = vi.fn();

describe('useSocketSync 再接続リセット (#考え中残り bug)', () => {
  beforeEach(() => { fakeSocket.handlers = {}; });

  it('再接続(connect)で agentStatus(考え中) がリセットされる', () => {
    const { result } = renderHook(() => useSocketSync('room1'));

    act(() => fakeSocket.trigger('agent:status', { room_id: 'room1', agent_id: 'a1', status: 'processing' }));
    expect(result.current.agentStatus).not.toBeNull();

    // スリープ復帰＝socket 再接続。idle を取りこぼしていても、ここで消えるべき。
    act(() => fakeSocket.trigger('connect'));
    expect(result.current.agentStatus).toBeNull();
  });

  it('再接続(connect)で typingUsers(入力中) もリセットされる', () => {
    const { result } = renderHook(() => useSocketSync('room1'));

    act(() => fakeSocket.trigger('typing:start', { room_id: 'room1', user_id: 'other', display_name: '田中' }));
    expect(Object.keys(result.current.typingUsers)).toHaveLength(1);

    act(() => fakeSocket.trigger('connect'));
    expect(Object.keys(result.current.typingUsers)).toHaveLength(0);
  });
});

/**
 * #413 会話中に他ルームの読み上げが重なって鳴っていた。
 *
 * ★ 会話は「1 回の再生」ではなく「続いているセッション」なので、
 *   あとから来た読み上げに譲って会話が止まるのは逆。**自動の読み上げの方が始まらない**。
 * ★ 読み上げを飛ばしてもメッセージ自体はルームに残るので、失われるものは無い。
 */
describe('useSocketSync — 会話が音声を掴んでいる間の自動読み上げ (#413)', () => {
  beforeEach(() => {
    fakeSocket.handlers = {};
    localStorage.setItem('ttsReadAloud', 'on');
    vi.mocked(playTtsSrc).mockClear();
    vi.mocked(speakAuto).mockClear();
    vi.mocked(globalThis.fetch).mockClear();
    releaseAudio('voice-chat:s1');
  });

  it('★★ 掴まれている間は読み上げを始めない (音声ファイルの経路)', async () => {
    renderHook(() => useSocketSync('room1'));
    holdAudio('voice-chat:s1');

    await act(async () => {
      fakeSocket.trigger('tts:audio', { room_id: 'room1', sender_id: 'other', url: '/media/tts-1.mp3' });
    });

    expect(playTtsSrc).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();   // ★ 取りに行きもしない
  });

  it('★★ ブラウザの読み上げ (tts:speak) も始めない', async () => {
    renderHook(() => useSocketSync('room1'));
    holdAudio('voice-chat:s1');

    await act(async () => {
      fakeSocket.trigger('tts:speak', { room_id: 'room1', sender_id: 'other', text: 'お知らせです' });
    });

    expect(speakAuto).not.toHaveBeenCalled();
  });

  it('★ 離されたら、また読み上げる', async () => {
    renderHook(() => useSocketSync('room1'));
    holdAudio('voice-chat:s1');
    releaseAudio('voice-chat:s1');

    await act(async () => {
      fakeSocket.trigger('tts:audio', { room_id: 'room1', sender_id: 'other', url: '/media/tts-1.mp3' });
    });

    expect(playTtsSrc).toHaveBeenCalled();
  });
});

/**
 * 2026-12-12 改善ループのフォーム 6・7 番 A (docs/07 §3.4)
 * - 7: 「読み上げる送り主」に選ばれた本人の端末では、自分の投稿を読まない (配るのは機械なので sender_id では分からない)
 * - 6: 同じ端末の 2 つ目のタブ・パネルでは鳴らさない (同じ読み上げの URL は 1 回だけ)
 */
describe('useSocketSync — 書いた人が自分なら読まない・同じ端末で 2 回鳴らさない', () => {
  beforeEach(() => {
    fakeSocket.handlers = {};
    localStorage.setItem('ttsReadAloud', 'on');
    localStorage.removeItem('tealusTtsRecent');
    vi.mocked(playTtsSrc).mockClear();
    vi.mocked(speakAuto).mockClear();
    releaseAudio('voice-chat:s1');
  });

  it('★★ 書いた人が自分 (u1) の読み上げは鳴らさない (音声ファイル・文の両方)', async () => {
    renderHook(() => useSocketSync('room1'));
    await act(async () => {
      fakeSocket.trigger('tts:audio', { room_id: 'room1', sender_id: 'bot', author_id: 'u1', url: '/api/bot/tts-audio/own' });
      fakeSocket.trigger('tts:speak', { room_id: 'room1', sender_id: 'bot', author_id: 'u1', text: '自分の投稿' });
    });
    expect(playTtsSrc).not.toHaveBeenCalled();
    expect(speakAuto).not.toHaveBeenCalled();
  });

  it('★ 書いた人がほかの人なら今までどおり鳴らす', async () => {
    renderHook(() => useSocketSync('room1'));
    await act(async () => {
      fakeSocket.trigger('tts:audio', { room_id: 'room1', sender_id: 'bot', author_id: 'u2', url: '/api/bot/tts-audio/theirs' });
    });
    expect(playTtsSrc).toHaveBeenCalledTimes(1);
  });

  it('★★ 同じ読み上げ (同じ URL) が 2 つのタブに届いても、鳴るのは 1 回', async () => {
    // ★ 偽の socket は 1 つの知らせに受け口を 1 つしか持たないので、1 枚目の受け口を取っておいて両方に渡す
    renderHook(() => useSocketSync('room1'));
    const first = fakeSocket.handlers['tts:audio'];
    renderHook(() => useSocketSync('room1'));   // 同じ端末の 2 つ目の画面 (目印も localStorage も同じ)
    const second = fakeSocket.handlers['tts:audio'];
    expect(first).not.toBe(second);
    const payload = { room_id: 'room1', sender_id: 'bot', url: '/api/bot/tts-audio/twice' };
    await act(async () => {
      await Promise.all([first(payload), second(payload)]);
    });
    expect(playTtsSrc).toHaveBeenCalledTimes(1);
  });
});

// #474 部屋を開いたままの端末が、画面が裏にある間も届いた投稿を既読にしていた
// (既読は人ごとに 1 つなので、他の端末に未読の数が出ない。トランシーバー履歴で報告)
describe('useSocketSync — 画面が見えているときだけ既読にする (#474)', () => {
  let visibility: DocumentVisibilityState = 'visible';
  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const markRead = () => vi.mocked(api.markRead);
  const readEmits = () => vi.mocked(fakeSocket.emit).mock.calls.filter((c) => (c as unknown[])[0] === 'message:read');
  const newMessage = (id: string, sender = 'other') =>
    fakeSocket.trigger('message:new', { id, room_id: 'room1', sender_id: sender, type: 'text', content: 'x' });

  beforeEach(() => {
    fakeSocket.handlers = {};
    localStorage.setItem('ttsReadAloud', 'off');
    localStorage.setItem('notificationSound', 'off');   // jsdom は音を鳴らせない
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    visibility = 'visible';
    markRead().mockClear();
    markRead().mockResolvedValue(undefined as never);
    vi.spyOn(fakeSocket, 'emit').mockClear();
  });

  it('見えている間は、届いた投稿をその場で既読にする (今までどおり)', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => newMessage('m1'));
    expect(markRead()).toHaveBeenCalledWith('room1', ['m1']);
    expect(readEmits()).toEqual([]);   // ★ 2026-10-30 socket では送らない (REST が「既読 N」を配る)
  });

  it('★★ 裏にある間に届いた投稿は、既読にしない', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setVisibility('hidden'));
    act(() => { newMessage('m1'); newMessage('m2'); });
    expect(markRead()).not.toHaveBeenCalled();
    expect(readEmits()).toEqual([]);
  });

  it('★★ 画面に戻ったとき、裏にある間の分をまとめて 1 回で既読にする', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setVisibility('hidden'));
    act(() => { newMessage('m1'); newMessage('m2'); });
    act(() => setVisibility('visible'));
    expect(markRead()).toHaveBeenCalledTimes(1);
    expect(markRead()).toHaveBeenCalledWith('room1', ['m1', 'm2']);
    expect(readEmits()).toEqual([]);   // ★ 2026-10-30 socket では送らない (REST が「既読 N」を配る)
  });

  it('★ 戻ったあとにもう一度裏→表にしても、同じ分を二重に既読にしない', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setVisibility('hidden'));
    act(() => newMessage('m1'));
    act(() => setVisibility('visible'));
    act(() => setVisibility('hidden'));
    act(() => setVisibility('visible'));
    expect(markRead()).toHaveBeenCalledTimes(1);
  });

  it('自分の投稿は、見えていても裏でも既読にしない', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => newMessage('mine', 'u1'));
    act(() => setVisibility('hidden'));
    act(() => newMessage('mine2', 'u1'));
    act(() => setVisibility('visible'));
    expect(markRead()).not.toHaveBeenCalled();
  });

  it('部屋を離れたら、溜めていた分は既読にしない (別の部屋で戻っても送らない)', () => {
    const { unmount } = renderHook(() => useSocketSync('room1'));
    act(() => setVisibility('hidden'));
    act(() => newMessage('m1'));
    unmount();
    act(() => setVisibility('visible'));
    expect(markRead()).not.toHaveBeenCalled();
  });
});

// #475 画面が見えていて部屋を開いている間だけ「見ている」を知らせる (通知の送り先から外してもらうため)
describe('useSocketSync — 部屋を見ていることを知らせる (#475)', () => {
  let visibility: DocumentVisibilityState = 'visible';
  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const viewingEmits = () => vi.mocked(fakeSocket.emit).mock.calls
    .filter((c) => (c as unknown[])[0] === 'room:viewing')
    .map((c) => (c as unknown[])[1]);

  beforeEach(() => {
    fakeSocket.handlers = {};
    localStorage.setItem('notificationSound', 'off');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    visibility = 'visible';
    vi.mocked(api.markRead).mockResolvedValue(undefined as never);
    vi.spyOn(fakeSocket, 'emit').mockClear();
  });

  it('★ 開いて見えていれば「見ている」を知らせる', () => {
    renderHook(() => useSocketSync('room1'));
    expect(viewingEmits()).toEqual([{ room_id: 'room1', viewing: true }]);
  });

  it('★★ 裏に回ったら「見ていない」、戻ったら「見ている」', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setVisibility('hidden'));
    act(() => setVisibility('visible'));
    expect(viewingEmits()).toEqual([
      { room_id: 'room1', viewing: true },
      { room_id: 'room1', viewing: false },
      { room_id: 'room1', viewing: true },
    ]);
  });

  it('★★ 部屋を離れたら「見ていない」', () => {
    const { unmount } = renderHook(() => useSocketSync('room1'));
    unmount();
    expect(viewingEmits().at(-1)).toEqual({ room_id: 'room1', viewing: false });
  });

  it('★ 裏で開いたときは「見ている」を知らせない', () => {
    visibility = 'hidden';
    renderHook(() => useSocketSync('room1'));
    expect(viewingEmits()).toEqual([]);
  });

  it('★★ 接続し直したら、見えていればもう一度知らせる (サーバーは切断で忘れる)', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => fakeSocket.trigger('connect'));
    expect(viewingEmits()).toEqual([
      { room_id: 'room1', viewing: true },
      { room_id: 'room1', viewing: true },
    ]);
  });
});

describe('useSocketSync — 画面に出ていても、人が使っていなければ既読にしない (2026-11-23)', () => {
  // 小野さん「トークが開かれていても操作がされていないものには未読をつける」(マルチ画面・複数の端末)
  const markRead = () => vi.mocked(api.markRead);
  const viewingEmits = () => vi.mocked(fakeSocket.emit).mock.calls
    .filter((c) => (c as unknown[])[0] === 'room:viewing')
    .map((c) => (c as unknown[])[1]);
  const newMessage = (id: string) =>
    fakeSocket.trigger('message:new', { id, room_id: 'room1', sender_id: 'other', type: 'text', content: 'x' });

  beforeEach(() => {
    fakeSocket.handlers = {};
    localStorage.setItem('ttsReadAloud', 'off');
    localStorage.setItem('notificationSound', 'off');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    att.using = true;
    markRead().mockClear();
    markRead().mockResolvedValue(undefined as never);
    vi.spyOn(fakeSocket, 'emit').mockClear();
  });
  afterEach(() => { att.using = true; });

  it('★★ 使っていない間 (別の窓で作業中・3 分触っていない) に届いた投稿は既読にしない', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setUsing(false));
    act(() => newMessage('m1'));
    expect(markRead()).not.toHaveBeenCalled();
  });

  it('★★ 使い始めたら、その間の分をまとめて 1 回で既読にする', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setUsing(false));
    act(() => { newMessage('m1'); newMessage('m2'); });
    act(() => setUsing(true));
    expect(markRead()).toHaveBeenCalledTimes(1);
    expect(markRead()).toHaveBeenCalledWith('room1', ['m1', 'm2']);
  });

  it('★★ 使っていない間は「見ていない」を知らせる (スマホに通知が届く)、使い始めたら「見ている」', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => setUsing(false));
    act(() => setUsing(true));
    expect(viewingEmits()).toEqual([
      { room_id: 'room1', viewing: true },
      { room_id: 'room1', viewing: false },
      { room_id: 'room1', viewing: true },
    ]);
  });

  it('★ 使っていない状態で開いた部屋は「見ている」を知らせない', () => {
    att.using = false;
    renderHook(() => useSocketSync('room1'));
    expect(viewingEmits()).toEqual([]);
  });
});

describe('useSocketSync — タグの知らせ (#496)', () => {
  beforeEach(() => { fakeSocket.handlers = {}; store.updateTags.mockClear(); store.removeTag.mockClear(); });

  it('★★ message:tags を受けたら、その投稿のタグを差し替える', () => {
    renderHook(() => useSocketSync('room1'));
    const tags = [{ id: 't1', name: 'TODO', is_todo: true, is_done: true }];
    act(() => fakeSocket.trigger('message:tags', { message_id: 'm1', room_id: 'room1', tags }));
    expect(store.updateTags).toHaveBeenCalledWith('m1', tags);
  });

  it('★ room:tag_deleted を受けたら、そのタグを全投稿から外す', () => {
    renderHook(() => useSocketSync('room1'));
    act(() => fakeSocket.trigger('room:tag_deleted', { room_id: 'room1', tag_id: 't1' }));
    expect(store.removeTag).toHaveBeenCalledWith('t1');
  });

  it('部屋を離れたら受け取りをやめる', () => {
    const { unmount } = renderHook(() => useSocketSync('room1'));
    unmount();
    expect(fakeSocket.handlers['message:tags']).toBeUndefined();
    expect(fakeSocket.handlers['room:tag_deleted']).toBeUndefined();
  });
});

/**
 * #505 部屋の画面が離れるときに room:leave を直接送り、一覧ごとその部屋から抜けていた。
 * ★ 出入りは窓口 (joinRoom / leaveRoom) を通す。窓口が数えて、最後の 1 つのときだけ抜ける
 */
describe('useSocketSync — 部屋への出入りは窓口を通す (#505)', () => {
  beforeEach(() => {
    fakeSocket.handlers = {};
    roomRefs.joinRoom.mockClear();
    roomRefs.leaveRoom.mockClear();
    vi.spyOn(fakeSocket, 'emit').mockClear();
  });

  it('★ 開いたら窓口で入り、離れたら窓口で抜ける', () => {
    const { unmount } = renderHook(() => useSocketSync('room1'));
    expect(roomRefs.joinRoom).toHaveBeenCalledWith('room1');
    unmount();
    expect(roomRefs.leaveRoom).toHaveBeenCalledWith('room1');
  });

  it('★★★ 離れるときに room:leave を直接送らない (一覧ごと抜けてしまう)', () => {
    const { unmount } = renderHook(() => useSocketSync('room1'));
    unmount();
    const leaves = vi.mocked(fakeSocket.emit).mock.calls.filter((c) => (c as unknown[])[0] === 'room:leave');
    expect(leaves).toEqual([]);
  });
});

/**
 * #505 開いている部屋では、1 件で通知音が 2 回鳴っていた (一覧 RoomList と部屋の画面が両方鳴らす)。
 * ★ 一覧は iframe の中以外ではいつも動いていて、どの部屋の新着でも鳴らす。部屋の画面では鳴らさない
 */
describe('useSocketSync — 新着の音は一覧が鳴らす (#505)', () => {
  beforeEach(() => {
    fakeSocket.handlers = {};
    localStorage.setItem('notificationSound', 'on');
  });

  it('★★ 開いている部屋に他の人の投稿が届いても、部屋の画面は音を鳴らさない', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    renderHook(() => useSocketSync('room1'));
    act(() => fakeSocket.trigger('message:new', { id: 'm1', room_id: 'room1', sender_id: 'other', type: 'text', content: 'x' }));
    expect(play).not.toHaveBeenCalled();
    play.mockRestore();
  });
});

/**
 * ★ #538 つなぎ直したとき・表に戻ったときは「追いつく」(catchUp)。最新に置き換え (fetchMessages) はしない
 */
describe('useSocketSync — 追いつく (#538)', () => {
  beforeEach(() => { fakeSocket.handlers = {}; store.catchUp.mockClear(); store.fetchMessages.mockClear(); });

  it('★★ つなぎ直したら、開いている部屋に追いつく', () => {
    renderHook(() => useSocketSync('room1'));
    store.fetchMessages.mockClear();
    act(() => fakeSocket.trigger('connect'));
    expect(store.catchUp).toHaveBeenCalledWith('room1');
    expect(store.fetchMessages).not.toHaveBeenCalled();
  });

  it('★★ 表に戻ったら、最新に置き換えず追いつく (読んでいた位置を消さない)', () => {
    renderHook(() => useSocketSync('room1'));
    store.fetchMessages.mockClear();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(store.catchUp).toHaveBeenCalledWith('room1');
    expect(store.fetchMessages).not.toHaveBeenCalled();
  });

  // ★ 改善ループ 27 回目: 切れていた間に既にある投稿・部屋・通話に起きた変化も取り直す (部屋を開き直すまで古いままだった)
  it('★★ つなぎ直したら、表示中の投稿の中身・部屋の情報・通話の状態も取り直す', async () => {
    renderHook(() => useSocketSync('room1'));
    store.refreshRecent.mockClear(); refreshRoom.mockClear(); fakeSocket.emitted = [];
    await act(async () => { fakeSocket.trigger('disconnect'); fakeSocket.trigger('connect'); await Promise.resolve(); await Promise.resolve(); });
    expect(store.refreshRecent).toHaveBeenCalledWith('room1');
    expect(refreshRoom).toHaveBeenCalledWith('room1');
    expect(fakeSocket.emitted).toContainEqual(['call:getStatus', { roomId: 'room1' }]);
  });

  it('★ 起動直後の最初の接続では取り直さない (開いたときの読み込みと 2 重になる)', async () => {
    renderHook(() => useSocketSync('room1'));
    store.refreshRecent.mockClear(); refreshRoom.mockClear();
    await act(async () => { fakeSocket.trigger('connect'); await Promise.resolve(); });
    expect(store.refreshRecent).not.toHaveBeenCalled();
    expect(refreshRoom).not.toHaveBeenCalled();
  });

  it('★ 切れている最中に開いた部屋は、つながったとき取り直す (開いたときの読み込みは失敗しているかもしれない)', async () => {
    disconnectedAtMount.value = true;
    try {
      renderHook(() => useSocketSync('room1'));
      store.refreshRecent.mockClear(); refreshRoom.mockClear();
      await act(async () => { fakeSocket.trigger('connect'); await Promise.resolve(); await Promise.resolve(); });
      expect(store.refreshRecent).toHaveBeenCalledWith('room1');
      expect(refreshRoom).toHaveBeenCalledWith('room1');
    } finally { disconnectedAtMount.value = false; }
  });
});
