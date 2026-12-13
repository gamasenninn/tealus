import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FormSchema, Message } from '../../src/types';

// api / socket / messageStore をモック (送信検証用)。★ REST 送信 (api.sendMessage) は #575 で消した。呼ばれないことを見る
const requestMock = vi.fn().mockResolvedValue({});
const sendMessageMock = vi.fn().mockResolvedValue({});
vi.mock('../../src/services/api', () => ({
  api: { request: (...a: unknown[]) => requestMock(...a), sendMessage: (...a: unknown[]) => sendMessageMock(...a) },
}));
// ★ #593 サーバは受け取りの返事 (ack) を返す。偽物も「保存できた」を返す (返さないと送信が 10 秒待つ)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const emitMock = vi.fn((...a: any[]) => {
  const last = a[a.length - 1];
  if (typeof last === 'function') (last as (r: unknown) => void)({ ok: true, id: 'new1' });
});
let connectListeners: Array<() => void> = [];
let socketConnected = true;
vi.mock('../../src/services/socket', () => ({
  getSocket: () => ({
    get connected() { return socketConnected; },
    emit: (...a: unknown[]) => emitMock(...a),
    once: (ev: string, fn: () => void) => { if (ev === 'connect') connectListeners.push(fn); },
    off: (_ev: string, fn: () => void) => { connectListeners = connectListeners.filter((x) => x !== fn); },
  }),
}));
const fetchMessagesMock = vi.fn().mockResolvedValue(undefined);
// hook-selector 対応 mock (二重回答防止の store 導出用)。messages は test ごとに差し替え。
const mockStore = vi.hoisted(() => ({ messages: [] as Array<Record<string, unknown>> }));
vi.mock('../../src/stores/messageStore', () => {
  const state = () => ({ messages: mockStore.messages, fetchMessages: fetchMessagesMock });
  const useMessageStore = (selector?: (s: ReturnType<typeof state>) => unknown) =>
    (selector ? selector(state()) : state());
  (useMessageStore as { getState?: () => ReturnType<typeof state> }).getState = () => state();
  return { useMessageStore };
});
vi.mock('../../src/stores/authStore', () => ({
  useAuthStore: (selector?: (s: { user: { id: string } }) => unknown) => {
    const s = { user: { id: 'u1' } };
    return selector ? selector(s) : s;
  },
}));

import FormBubble from '../../src/components/chat/FormBubble';

const SCHEMA: FormSchema = {
  version: 1,
  title: 'Day59 Q0',
  reply_mention: '@cc-organon',
  fields: [
    {
      id: 'q1', type: 'radio', label: '笹沼さんは?', required: true,
      options: [
        { value: 'record', label: '記録のみ' },
        { value: 'other', label: 'その他', allow_text: true, text_label: '補足' },
      ],
    },
    { id: 'q2', type: 'text', label: '記録方針', multiline: true },
  ],
};

const MSG = { id: 'form-msg-1', type: 'form' } as Message;

describe('FormBubble', () => {
  beforeEach(() => { requestMock.mockClear(); sendMessageMock.mockClear(); fetchMessagesMock.mockClear(); emitMock.mockClear(); socketConnected = true; mockStore.messages = []; localStorage.clear(); });

  it('title と radio option / text field を描画', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    expect(screen.getByText(/Day59 Q0/)).toBeTruthy();
    expect(screen.getByText('記録のみ')).toBeTruthy();
    expect(screen.getByText('その他')).toBeTruthy();
    expect(screen.getByText('笹沼さんは?')).toBeTruthy();
  });

  it('required 未選択なら送信ボタンが disabled', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    const btn = screen.getByRole('button', { name: '回答する' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('allow_text 付き option 選択で補足欄が出る', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    // 初期は補足欄なし
    expect(screen.queryByPlaceholderText('補足')).toBeNull();
    fireEvent.click(screen.getByLabelText('その他'));
    expect(screen.getByPlaceholderText('補足')).toBeTruthy();
  });

  it('★ socket 接続時は message:send で送る (webhook 発火経路 = cc-queue 起動)', async () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByLabelText('記録のみ'));
    const btn = screen.getByRole('button', { name: '回答する' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(emitMock).toHaveBeenCalledTimes(1));
    const [event, payload] = emitMock.mock.calls[0];
    expect(event).toBe('message:send');
    expect(payload.room_id).toBe('room1');
    expect(payload.reply_to).toBe('form-msg-1');
    expect(payload.content.startsWith('@cc-organon\n')).toBe(true); // 先頭 mention = cc-queue trigger
    expect(payload.content).toContain('笹沼さんは?: 記録のみ');
    expect(requestMock).not.toHaveBeenCalled(); // socket 時は REST を使わない
  });

  // ★ #537 切れていても REST に回さない。つながり直すのを待って socket で送る
  it('★ socket 未接続時は REST に回さず、つながったら socket で送る', async () => {
    socketConnected = false;
    connectListeners = [];
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByLabelText('記録のみ'));
    fireEvent.click(screen.getByRole('button', { name: '回答する' }));
    await waitFor(() => expect(connectListeners).toHaveLength(1));
    expect(emitMock).not.toHaveBeenCalled();
    socketConnected = true;
    await act(async () => { connectListeners.forEach((fn) => fn()); });
    await waitFor(() => expect(emitMock).toHaveBeenCalledTimes(1));
    const [event, payload] = emitMock.mock.calls[0];
    expect(event).toBe('message:send');
    expect(payload.room_id).toBe('room1');
    expect(payload.reply_to).toBe('form-msg-1');
    expect(payload.content).toContain('笹沼さんは?: 記録のみ');
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('★ 既に自分が回答済み(store に回答返信あり)なら「回答済み」表示で送信不可', () => {
    // リロード後や他端末でも、既存の回答返信から per-user の回答済みを導出しボタンを締める
    mockStore.messages = [
      { id: 'a1', reply_to: 'form-msg-1', sender_id: 'u1', content: '@cc-organon\n\n【回答】Day59 Q0\n笹沼さんは?: 記録のみ' },
    ];
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    const btn = screen.getByRole('button', { name: '回答済み' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('他人の回答返信では自分のボタンは締まらない (per-user)', () => {
    mockStore.messages = [
      { id: 'a2', reply_to: 'form-msg-1', sender_id: 'u2', content: '@cc-organon\n\n【回答】Day59 Q0\n笹沼さんは?: 記録のみ' },
    ];
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    expect(screen.getByRole('button', { name: '回答する' })).toBeTruthy();
  });

  it('送信後はボタンが「回答済み」になり再送信しない', async () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByLabelText('記録のみ'));
    fireEvent.click(screen.getByRole('button', { name: '回答する' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '回答済み' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '回答済み' }));
    expect(emitMock).toHaveBeenCalledTimes(1); // 増えない
  });

  // ★ 改善ループ 10-13 の 5.: 送れなかったときはボタンが戻るだけで、何も出なかった
  it('★ 送れなかったら理由を出し、もう一度押せる (入力は残る)', async () => {
    emitMock.mockImplementationOnce((...a: unknown[]) => {
      const last = a[a.length - 1];
      if (typeof last === 'function') (last as (r: unknown) => void)({ ok: false, error: 'このルームのメンバーではありません' });
    });
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByLabelText('記録のみ'));
    fireEvent.click(screen.getByRole('button', { name: '回答する' }));
    await waitFor(() => expect(screen.getByText(/このルームのメンバーではありません/)).toBeTruthy());
    expect(screen.getByRole('button', { name: '回答する' })).toBeTruthy();
    // 送り直せたら理由は消える
    fireEvent.click(screen.getByRole('button', { name: '回答する' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '回答済み' })).toBeTruthy());
    expect(screen.queryByText(/このルームのメンバーではありません/)).toBeNull();
  });

  // ── 畳み込み ──────────────────────────────────────────────
  // Q0 のような長いフォームが流れを占有するため、タイトルだけ残して畳めるようにする。
  // ★ 回答済みでも自動では畳まない: 既存の「回答済みで送信不可」の可視性を壊さないため。

  it('★ 畳むと本文(intro/フィールド/送信ボタン)が消え、タイトルは残る', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    expect(screen.getByText('笹沼さんは?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '折りたたむ' }));

    expect(screen.queryByText('笹沼さんは?')).toBeNull();
    expect(screen.queryByRole('button', { name: '回答する' })).toBeNull();
    expect(screen.getByText(/Day59 Q0/)).toBeTruthy(); // タイトルは残る = 何のフォームか分かる
  });

  it('畳んだあと展開すると元に戻る', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: '折りたたむ' }));
    fireEvent.click(screen.getByRole('button', { name: '展開する' }));
    expect(screen.getByText('笹沼さんは?')).toBeTruthy();
    expect(screen.getByRole('button', { name: '回答する' })).toBeTruthy();
  });

  it('畳んでも入力中の値は失われない', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByLabelText('記録のみ'));
    fireEvent.click(screen.getByRole('button', { name: '折りたたむ' }));
    fireEvent.click(screen.getByRole('button', { name: '展開する' }));
    expect((screen.getByLabelText('記録のみ') as HTMLInputElement).checked).toBe(true);
  });

  // ── 横拡張 ────────────────────────────────────────────────
  // ★ 幅の仕組みは新設しない。bubble の既存 expanded (.bubble-content-row 80%→100%) を
  //   そのまま使う。FormBubble は onDoubleClick を stopPropagation しているため
  //   (フォーム操作の誤爆防止)、既存のダブルクリック経路だけが届かない。明示の操作子で補う。

  it('★ 横拡張ボタンは onToggleExpand を呼ぶ (bubble 側の expanded を使い回す)', () => {
    const onToggleExpand = vi.fn();
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" onToggleExpand={onToggleExpand} />);
    fireEvent.click(screen.getByRole('button', { name: '横に広げる' }));
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it('expanded=true のときはラベルが「幅を戻す」になる', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" expanded onToggleExpand={vi.fn()} />);
    expect(screen.getByRole('button', { name: '幅を戻す' })).toBeTruthy();
  });

  it('onToggleExpand が無ければ横拡張ボタンは出さない', () => {
    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    expect(screen.queryByRole('button', { name: '横に広げる' })).toBeNull();
  });

  // ── 畳み込みの永続化 ─────────────────────────────────────
  // 「畳む」= もう見なくていい、という意図はルーム移動やリロードを跨いで残るべき。
  // component の state だけだと unmount で開いた状態に戻ってしまう (dogfood で判明)。

  it('★ 畳んだ状態は再マウント後も残る (別ルームから戻っても畳まれたまま)', () => {
    const { unmount } = render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: '折りたたむ' }));
    unmount(); // 別ルームへ移動して戻る = 再マウント

    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    expect(screen.queryByText('笹沼さんは?')).toBeNull();
    expect(screen.getByRole('button', { name: '展開する' })).toBeTruthy();
  });

  it('展開し直した状態も再マウント後に残る', () => {
    const { unmount } = render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: '折りたたむ' }));
    fireEvent.click(screen.getByRole('button', { name: '展開する' }));
    unmount();

    render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    expect(screen.getByText('笹沼さんは?')).toBeTruthy();
  });

  it('畳み込みはフォームごとに独立して覚える', () => {
    const other = { id: 'form-msg-2', type: 'form' } as Message;
    const { unmount } = render(<FormBubble message={MSG} schema={SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: '折りたたむ' }));
    unmount();

    render(<FormBubble message={other} schema={SCHEMA} roomId="room1" />);
    expect(screen.getByText('笹沼さんは?')).toBeTruthy(); // 別フォームは畳まれない
  });

  // ── ダブルクリックでの横拡張 ───────────────────────────────
  // 他の bubble は「ダブルクリックで幅 80%→100%」。フォームだけ全面 stopPropagation して
  // いたので、そこだけ操作感が揃っていなかった。実害は「書きかけを単語選択で直すたびに
  // 幅が飛ぶ」= 文字入力欄に集中するので、そこだけ止めて残りは通す。
  // ★ ラジオ/チェックは冪等で実害が無いため通す。将来 date 等が増えても
  //   「文字入力系は止める」で自動的に正しくなるよう、type で判定する。

  const renderInParent = (onDouble: () => void) =>
    render(
      <div onDoubleClick={onDouble}>
        <FormBubble message={MSG} schema={SCHEMA} roomId="room1" />
      </div>
    );

  it('★ textarea の上でのダブルクリックは伝播しない (入力中に幅が飛ばない)', () => {
    const onDouble = vi.fn();
    const { container } = renderInParent(onDouble);
    fireEvent.doubleClick(container.querySelector('textarea')!);
    expect(onDouble).not.toHaveBeenCalled();
  });

  it('★ 補足の text input の上でも伝播しない', () => {
    const onDouble = vi.fn();
    renderInParent(onDouble);
    fireEvent.click(screen.getByLabelText('その他'));
    fireEvent.doubleClick(screen.getByPlaceholderText('補足'));
    expect(onDouble).not.toHaveBeenCalled();
  });

  it('★ タイトルの上でのダブルクリックは伝播する (他の bubble と同じ操作感)', () => {
    const onDouble = vi.fn();
    renderInParent(onDouble);
    fireEvent.doubleClick(screen.getByText(/Day59 Q0/));
    expect(onDouble).toHaveBeenCalledTimes(1);
  });

  it('ラジオ本体の上では伝播する (選択は冪等で実害が無い)', () => {
    const onDouble = vi.fn();
    renderInParent(onDouble);
    fireEvent.doubleClick(screen.getByLabelText('記録のみ'));
    expect(onDouble).toHaveBeenCalledTimes(1);
  });

  it('ラジオのラベル文字の上でも伝播する', () => {
    const onDouble = vi.fn();
    renderInParent(onDouble);
    fireEvent.doubleClick(screen.getByText('記録のみ'));
    expect(onDouble).toHaveBeenCalledTimes(1);
  });

  it('横拡張ボタンのクリックは bubble へ伝播しない (ダブルクリック誤爆防止と同じ理由)', () => {
    const onToggleExpand = vi.fn();
    const onParentClick = vi.fn();
    render(
      <div onClick={onParentClick}>
        <FormBubble message={MSG} schema={SCHEMA} roomId="room1" onToggleExpand={onToggleExpand} />
      </div>
    );
    fireEvent.click(screen.getByRole('button', { name: '横に広げる' }));
    expect(onParentClick).not.toHaveBeenCalled();
  });
});

// 12-12 小野さん: 問いが「どの音声のどこか」を持っていれば、そこから編集画面を開ける (utils/formSource)
describe('FormBubble — 問いの場所 (source)', () => {
  const SRC_ID = '11111111-2222-4333-8444-555555555555';
  const SRC_SCHEMA: FormSchema = {
    version: 1,
    title: '通話履歴 修正の確認',
    fields: [
      { id: 'q1', type: 'radio', label: '[1:49] 正能さん → 西濃さん', options: [{ value: 'ok', label: '直したままでよい' }],
        source: { message_id: SRC_ID, at: '1:49' } },
      { id: 'q2', type: 'text', label: '場所の無い問い' },
    ],
  };

  beforeEach(() => { fetchMessagesMock.mockReset(); mockStore.messages = []; localStorage.clear(); });

  it('場所のある問いにだけ「開く」と「投稿へ」が出る', () => {
    render(<FormBubble message={MSG} schema={SRC_SCHEMA} roomId="room1" />);
    expect(screen.getAllByRole('button', { name: /開く/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /開く 1:49/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /投稿へ/ })).toHaveLength(1);
  });

  it('投稿が読み込み済みなら、そのまま編集を開く合図 (秒つき) を出す', async () => {
    mockStore.messages = [{ id: SRC_ID }];
    const seen = vi.fn();
    const h = (e: Event) => seen((e as CustomEvent).detail);
    window.addEventListener('form:open-source', h);
    render(<FormBubble message={MSG} schema={SRC_SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: /開く 1:49/ }));
    await waitFor(() => expect(seen).toHaveBeenCalledWith({ messageId: SRC_ID, at: 109 }));
    expect(fetchMessagesMock).not.toHaveBeenCalled();
    window.removeEventListener('form:open-source', h);
  });

  it('読み込まれていなければ、その投稿の周りを読み込んでから開く', async () => {
    fetchMessagesMock.mockImplementation(async () => { mockStore.messages = [{ id: SRC_ID }]; });
    const seen = vi.fn();
    const h = (e: Event) => seen((e as CustomEvent).detail);
    window.addEventListener('form:open-source', h);
    render(<FormBubble message={MSG} schema={SRC_SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: /開く 1:49/ }));
    await waitFor(() => expect(seen).toHaveBeenCalledWith({ messageId: SRC_ID, at: 109 }));
    expect(fetchMessagesMock).toHaveBeenCalledWith('room1', SRC_ID);
    window.removeEventListener('form:open-source', h);
  });

  it('読み込んでも見つからなければ (別の部屋・消えた投稿)、そう書いて開かない', async () => {
    const seen = vi.fn();
    const h = (e: Event) => seen((e as CustomEvent).detail);
    window.addEventListener('form:open-source', h);
    render(<FormBubble message={MSG} schema={SRC_SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: /開く 1:49/ }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/見つかりません/));
    expect(seen).not.toHaveBeenCalled();
    window.removeEventListener('form:open-source', h);
  });

  it('改善ループ 163: 吹き出しが外れて (一覧の置き換え) 描き直されても、書きかけの答えは残る', () => {
    const MSG2 = { ...MSG, id: 'draft-form-1' };
    const { unmount } = render(<FormBubble message={MSG2} schema={SRC_SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('radio', { name: '直したままでよい' }));
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: '書きかけ' } });
    unmount();
    render(<FormBubble message={MSG2} schema={SRC_SCHEMA} roomId="room1" />);
    expect((screen.getByRole('radio', { name: '直したままでよい' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getAllByRole('textbox')[0] as HTMLInputElement).value).toBe('書きかけ');
  });

  it('「投稿へ」はトーク画面のその投稿へ動かす合図を出す (既存の message:scroll-to)', () => {
    const seen = vi.fn();
    const h = (e: Event) => seen((e as CustomEvent).detail);
    window.addEventListener('message:scroll-to', h);
    render(<FormBubble message={MSG} schema={SRC_SCHEMA} roomId="room1" />);
    fireEvent.click(screen.getByRole('button', { name: /投稿へ/ }));
    expect(seen).toHaveBeenCalledWith({ id: SRC_ID });
    window.removeEventListener('message:scroll-to', h);
  });
});
