import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * #700 吹き出しの中で直す: 部屋ごとの置き場 (docs/tealus_voice_ui_wireframe.md §7.1 約束 2・5・7)。
 * 保存しない条件・失敗したら移らない・比べる相手は開いたときの文・保存の後に元の文を置き直す。
 */
const editTranscriptionMock = vi.fn();
vi.mock('../src/services/api', () => ({
  api: { editTranscription: (...a: unknown[]) => editTranscriptionMock(...a) },
}));
const updateTranscriptionMock = vi.fn();
vi.mock('../src/stores/messageStore', () => ({
  useMessageStore: { getState: () => ({ updateTranscription: updateTranscriptionMock }) },
}));

import { useInlineEditStore, isInlineEditing, hasUnsavedInlineEdit, discardIfDeletedInList } from '../src/stores/inlineEditStore';
import { pendingSave, isDirty } from '../src/utils/transcriptEditor';

const st = () => useInlineEditStore.getState();

describe('transcriptEditor (窓と吹き出しで共通の決まり)', () => {
  it('空・比べる相手と同じ (前後の空白は無視) なら保存しない', () => {
    expect(pendingSave('  ', 'a')).toBeNull();
    expect(pendingSave(' abc ', 'abc')).toBeNull();
    expect(pendingSave('abd ', 'abc')).toBe('abd');
    expect(isDirty('abc ', ' abc')).toBe(false);
    expect(isDirty('abd', 'abc')).toBe(true);
  });
});

describe('inlineEditStore', () => {
  beforeEach(() => {
    useInlineEditStore.setState({ drafts: {} });
    editTranscriptionMock.mockReset();
    updateTranscriptionMock.mockReset();
    editTranscriptionMock.mockImplementation(async (_id: string, text: string) => ({ transcription: { formatted_text: text, version: 2 } }));
  });

  it('開く: 部屋ごとに 1 つ。開いたときの文が比べる相手', async () => {
    expect(await st().open('r1', 'a', 'AAA')).toBe(true);
    expect(st().drafts.r1).toMatchObject({ id: 'a', text: 'AAA', base: 'AAA' });
    expect(isInlineEditing('r1')).toBe(true);
    expect(isInlineEditing('r2')).toBe(false);
  });

  it('変えていなければ閉じても保存しない', async () => {
    await st().open('r1', 'a', 'AAA');
    expect(await st().close('r1')).toBe(true);
    expect(editTranscriptionMock).not.toHaveBeenCalled();
    expect(st().drafts.r1).toBeUndefined();
  });

  it('変えたら閉じるときに保存し、本体が返した文で store を直す', async () => {
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    expect(hasUnsavedInlineEdit()).toBe(true);
    expect(await st().close('r1')).toBe(true);
    expect(editTranscriptionMock).toHaveBeenCalledWith('a', 'AAB');
    expect(updateTranscriptionMock).toHaveBeenCalledWith('a', { formatted_text: 'AAB', version: 2, status: 'done' });
    expect(st().drafts.r1).toBeUndefined();
    expect(hasUnsavedInlineEdit()).toBe(false);
  });

  it('保存に失敗したら閉じない・移らない・理由を持つ・文は残る', async () => {
    editTranscriptionMock.mockRejectedValue(new Error('403'));
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    expect(await st().close('r1')).toBe(false);
    expect(st().drafts.r1).toMatchObject({ id: 'a', text: 'AAB', saving: false });
    expect(st().drafts.r1.error).toBeTruthy();
    expect(await st().goTo('r1', 'b', 'BBB')).toBe(false);
    expect(st().drafts.r1.id).toBe('a');
    // 別の便を開こうとしても開かない (画面に無い便の失敗。呼び手が通知を出す)
    expect(await st().open('r1', 'c', 'CCC')).toBe(false);
    expect(st().drafts.r1.id).toBe('a');
  });

  it('前/次: 保存してから隣へ', async () => {
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    expect(await st().goTo('r1', 'b', 'BBB')).toBe(true);
    expect(editTranscriptionMock).toHaveBeenCalledTimes(1);
    expect(st().drafts.r1).toMatchObject({ id: 'b', text: 'BBB', base: 'BBB', error: null });
  });

  it('確定: 保存して開いたまま。元の文を本体が返した文に置き直す (自分の保存を「ほかで直された」と取り違えない)', async () => {
    editTranscriptionMock.mockResolvedValue({ transcription: { formatted_text: 'AAB。', version: 2 } });
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    expect(await st().save('r1')).toBe(true);
    expect(st().drafts.r1).toMatchObject({ id: 'a', text: 'AAB。', base: 'AAB。' });
    // 自分の保存の知らせが socket で届いても入れ替わらない
    st().upstream('r1', 'a', 'AAB。');
    expect(st().drafts.r1).toMatchObject({ text: 'AAB。', changedElsewhere: false });
  });

  it('ほかで直された: 打っていなければ新しい文に入れ替え、打っていれば自分の文を残して印を付ける', async () => {
    await st().open('r1', 'a', 'AAA');
    st().upstream('r1', 'a', 'XXX');
    expect(st().drafts.r1).toMatchObject({ text: 'XXX', base: 'XXX', changedElsewhere: false });
    st().setText('r1', 'XXY');
    st().upstream('r1', 'a', 'ZZZ');
    expect(st().drafts.r1).toMatchObject({ text: 'XXY', changedElsewhere: true });
    // 違う便の知らせは関係ない
    st().upstream('r1', 'b', 'QQQ');
    expect(st().drafts.r1.text).toBe('XXY');
  });

  it('削除されたら捨てる', async () => {
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    st().discard('r1');
    expect(st().drafts.r1).toBeUndefined();
    expect(editTranscriptionMock).not.toHaveBeenCalled();
  });

  it('同じ便を開き直しても打った文は残る (吹き出しが消えて戻ったとき)', async () => {
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    expect(await st().open('r1', 'a', 'AAA')).toBe(true);
    expect(st().drafts.r1.text).toBe('AAB');
  });

  it('保存中に別の便を開いても、通るのを待ってから開く (嘘の失敗にしない)', async () => {
    let release: () => void = () => {};
    editTranscriptionMock.mockImplementationOnce((_id: string, text: string) => new Promise((r) => { release = () => r({ transcription: { formatted_text: text, version: 2 } }); }));
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    const saving = st().save('r1');
    const opening = st().open('r1', 'b', 'BBB');
    release();
    expect(await saving).toBe(true);
    expect(await opening).toBe(true);
    expect(st().drafts.r1.id).toBe('b');
    expect(editTranscriptionMock).toHaveBeenCalledTimes(1);
  });

  it('保存の往復の間に打った字は消さない (閉じずに残す)', async () => {
    let release: () => void = () => {};
    editTranscriptionMock.mockImplementationOnce((_id: string, text: string) => new Promise((r) => { release = () => r({ transcription: { formatted_text: text, version: 2 } }); }));
    await st().open('r1', 'a', 'AAA');
    st().setText('r1', 'AAB');
    const closing = st().close('r1');
    st().setText('r1', 'AABC');
    release();
    expect(await closing).toBe(false);
    expect(st().drafts.r1).toMatchObject({ id: 'a', text: 'AABC', base: 'AAB' });
  });

  it('知らせが届かない間に削除されていたら、読み込んだ一覧で捨てる', async () => {
    await st().open('r1', 'a', 'AAA');
    expect(discardIfDeletedInList('r1', [{ id: 'a', is_deleted: false }])).toBe(false);
    expect(discardIfDeletedInList('r1', [{ id: 'a', is_deleted: true }])).toBe(true);
    expect(st().drafts.r1).toBeUndefined();
  });

  it('ログアウトで全部捨てる', async () => {
    await st().open('r1', 'a', 'AAA');
    await st().open('r2', 'x', 'XXX');
    st().clearAll();
    expect(st().drafts).toEqual({});
  });
});
