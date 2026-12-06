/**
 * メディア一覧: 遅れて返った古い応答が、新しい結果を上書きする (2026-09-27、#461 と同じ形)
 *
 * ★ 検索画面 (#461) で、応答を返ってきた順に画面へ入れていたため古い結果が新しい結果を上書きした。
 *   メディア一覧のタグ・種類の切り替えも同じ作りだった。
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';

const getMediaGallery = vi.fn();
vi.mock('../../src/services/api', () => ({
  api: {
    getMediaGallery: (...a: unknown[]) => getMediaGallery(...a),
    getRoomTags: vi.fn(() => Promise.resolve({ tags: [{ id: 't1', name: 'クレーム' }] })),
    getRoom: vi.fn(() => Promise.resolve({ room: { name: '通話履歴' } })),
  },
}));

import MediaGallery from '../../src/components/media/MediaGallery';

const item = (id: string, name: string) => ({
  id, file_name: name, file_path: `${id}.jpg`, thumbnail_path: null, mime_type: 'image/jpeg',
  message_id: `m-${id}`, message_created_at: '2026-09-27T00:00:00Z',
});

describe('MediaGallery — 古い応答で新しい結果を上書きしない', () => {
  it('★★ タグを選んだ後に、選ぶ前の遅い応答が届いても、選んだタグの結果のまま', async () => {
    let resolveSlow: (v: unknown) => void = () => {};
    getMediaGallery.mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }));   // 最初 (タグなし) は遅い
    getMediaGallery.mockImplementationOnce(() => Promise.resolve({ media: [item('new', 'タグの写真.jpg')], has_more: false }));

    render(
      <MemoryRouter initialEntries={['/rooms/R1/media']}>
        <Routes><Route path="/rooms/:roomId/media" element={<MediaGallery />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByText(/クレーム/));
    expect(await screen.findByAltText('タグの写真.jpg')).toBeTruthy();

    resolveSlow({ media: [item('old', '全部の写真.jpg')], has_more: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByAltText('全部の写真.jpg')).toBeNull();
    expect(screen.getByAltText('タグの写真.jpg')).toBeTruthy();
  });
});

// ★ 2026-12-05 小野さん判断「案のまま」: 「選ぶ」で何件も選び、まとめて別の部屋へ転送する・移す
describe('MediaGallery — 選んでまとめて転送する・移す', () => {
  const photo = (id: string, messageId: string, senderId: string, at: string) => ({
    id, file_name: `${id}.jpg`, file_path: `${id}.jpg`, thumbnail_path: null, mime_type: 'image/jpeg',
    message_id: messageId, sender_id: senderId, message_created_at: at,
  });
  const open = async () => {
    getMediaGallery.mockReset();
    getMediaGallery.mockResolvedValue({ media: [
      photo('p3', 'm-3', 'other', '2026-12-05T03:00:00Z'),
      photo('p2b', 'm-2', 'me', '2026-12-05T02:00:00Z'),   // m-2 は 2 枚入りの束
      photo('p2a', 'm-2', 'me', '2026-12-05T02:00:00Z'),
      photo('p1', 'm-1', 'me', '2026-12-05T01:00:00Z'),
    ], has_more: false });
    const { useAuthStore } = await import('../../src/stores/authStore');
    const { useRoomStore } = await import('../../src/stores/roomStore');
    const { useConfirmStore } = await import('../../src/stores/confirmStore');
    useAuthStore.setState({ user: { id: 'me', role: 'user', display_name: '私' } } as never);
    useRoomStore.setState({ rooms: [{ id: 'R1', type: 'group', name: '通話履歴' }, { id: 'R2', type: 'group', name: '出品' }], fetchRooms: vi.fn() } as never);
    render(
      <MemoryRouter initialEntries={['/rooms/R1/media']}>
        <Routes><Route path="/rooms/:roomId/media" element={<MediaGallery />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findByAltText('p1.jpg');
    return { answer: async (ok: boolean) => {
      await vi.waitFor(() => expect(useConfirmStore.getState().state).not.toBeNull());
      const body = useConfirmStore.getState().state!.body;
      useConfirmStore.getState()._resolve(ok);
      return body;
    } };
  };

  it('ふだんは今までどおり (帯は出ない)。「選ぶ」を押すと、写真を押しても開かずに印が付く', async () => {
    await open();
    expect(screen.queryByRole('toolbar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    fireEvent.click(screen.getByAltText('p1.jpg'));
    expect(screen.getByText('1 件を選択中')).toBeTruthy();
    expect(screen.getByAltText('p1.jpg').closest('.gallery-item')!.className).toContain('selected');
  });

  it('★ 束 (1 つの投稿に何枚も) は、1 枚を押すと全部に印が付き、数は 1 件', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    fireEvent.click(screen.getByAltText('p2a.jpg'));
    expect(screen.getByAltText('p2b.jpg').closest('.gallery-item')!.className).toContain('selected');
    expect(screen.getByText('1 件を選択中')).toBeTruthy();
  });

  it('★ 「移す」: 送り先を選んで確かめに答えると、古い順に転送して元を消す。自分の投稿でないものは元を残し、結果に書く', async () => {
    const { api } = await import('../../src/services/api');
    const forwardMedia = vi.fn(async () => ({})); const deleteMessage = vi.fn(async () => ({}));
    Object.assign(api, { forwardMedia, deleteMessage });
    const { answer } = await open();
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    for (const alt of ['p3.jpg', 'p2a.jpg', 'p1.jpg']) fireEvent.click(screen.getByAltText(alt));
    expect(screen.getByText('3 件を選択中')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '移す' }));
    fireEvent.click(screen.getByText('出品'));
    const body = await answer(true);
    expect(body).toContain('3 件を「出品」へ移しますか');
    expect(body).toContain('自分の投稿でない 1 件');
    expect(await screen.findByText(/3 件を「出品」へ移しました/)).toBeTruthy();
    expect(forwardMedia.mock.calls).toEqual([['R2', 'm-1'], ['R2', 'm-2'], ['R2', 'm-3']]);
    expect(deleteMessage.mock.calls).toEqual([['R1', 'm-1'], ['R1', 'm-2']]);
    expect(screen.getByText(/うち 1 件は、自分の投稿でないので元を残しています/)).toBeTruthy();
    expect(screen.queryByRole('toolbar')).toBeNull();   // 終わったら選ぶのをやめる
  });

  it('★ 「転送」は元を消さない。確かめで「やめる」なら何も送らない', async () => {
    const { api } = await import('../../src/services/api');
    const forwardMedia = vi.fn(async () => ({})); const deleteMessage = vi.fn(async () => ({}));
    Object.assign(api, { forwardMedia, deleteMessage });
    const { answer } = await open();
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    fireEvent.click(screen.getByAltText('p1.jpg'));
    fireEvent.click(screen.getByRole('button', { name: '転送' }));
    fireEvent.click(screen.getByText('出品'));
    await answer(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(forwardMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('出品'));
    await answer(true);
    expect(await screen.findByText(/1 件を「出品」へ転送しました/)).toBeTruthy();
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  // ★ 改善ループ 154: 音声は転送の口が断る。選べてしまうと、古い順に進んだ途中で止まり、残りが送られなかった
  it('★ 音声は選べない (押すと、できないことを伝える)。写真は選べる', async () => {
    await open();
    getMediaGallery.mockResolvedValue({ media: [
      { ...photo('v1', 'm-v', 'me', '2026-12-05T04:00:00Z'), file_name: 'v1.webm', mime_type: 'audio/webm', message_type: 'voice' },
      photo('p1', 'm-1', 'me', '2026-12-05T01:00:00Z'),
    ], has_more: false });
    fireEvent.click(screen.getByText(/クレーム/));   // 引き直す
    const voice = await screen.findByText('v1.webm');
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    fireEvent.click(voice);
    expect(screen.getByText('0 件を選択中')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('音声は、まとめて転送・移すことができません');
    expect(voice.closest('.gallery-item')!.className).toContain('unselectable');
    fireEvent.click(screen.getByAltText('p1.jpg'));
    expect(screen.getByText('1 件を選択中')).toBeTruthy();
  });

  it('★ 途中で止まったら、済んだ分だけ選択から外し、残りは選んだまま (やり直しで二重に送らない)', async () => {
    const { api } = await import('../../src/services/api');
    const forwardMedia = vi.fn(async (_room: string, id: string) => { if (id === 'm-2') throw new Error('だめ'); return {}; });
    Object.assign(api, { forwardMedia, deleteMessage: vi.fn(async () => ({})) });
    const { answer } = await open();
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    for (const alt of ['p3.jpg', 'p2a.jpg', 'p1.jpg']) fireEvent.click(screen.getByAltText(alt));
    fireEvent.click(screen.getByRole('button', { name: '転送' }));
    fireEvent.click(screen.getByText('出品'));
    await answer(true);
    expect(await screen.findByText(/3 件中 1 件まで/)).toBeTruthy();
    expect(screen.getByText('2 件を選択中')).toBeTruthy();   // m-1 は済んだので外れ、m-2・m-3 が残る
    expect(screen.getByAltText('p1.jpg').closest('.gallery-item')!.className).not.toContain('selected');
    expect(screen.getByAltText('p3.jpg').closest('.gallery-item')!.className).toContain('selected');
  });

  it('送り先の一覧に、いまの部屋は出さない', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: '選ぶ' }));
    fireEvent.click(screen.getByAltText('p1.jpg'));
    fireEvent.click(screen.getByRole('button', { name: '転送' }));
    expect(screen.getByText('出品')).toBeTruthy();
    expect(screen.queryByText('通話履歴')).toBeNull();
  });
});

// ★ 2026-10-23 小野さん判断 (改善ループ 12 回目の B6): 読み込みの失敗を「メディアはまだありません」と同じ画面にしない
describe('MediaGallery — 読み込みの失敗', () => {
  it('★ 失敗したら「読み込めませんでした: 理由」を出し、「まだありません」は出さない', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getMediaGallery.mockReset();
    getMediaGallery.mockRejectedValue(new Error('時間がかかりすぎました。電波を確かめて、もう一度お試しください'));
    render(
      <MemoryRouter initialEntries={['/rooms/R1/media']}>
        <Routes><Route path="/rooms/:roomId/media" element={<MediaGallery />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('読み込めませんでした: 時間がかかりすぎました');
    expect(screen.queryByText('メディアはまだありません')).toBeNull();
  });
});
