/**
 * 部屋の設定で選んだ送り主の投稿を読み上げる (2026-12-09、小野さん判断 A。docs/07 §3.4)
 *
 * ★ 既定は空 = 今までどおりアシスタントの返事だけ。選んだ送り主の、文字の投稿だけを読む
 */
import { readAloudText } from '../../src/lib/ttsReadSenders.mts';

const msg = (over: Record<string, unknown> = {}) => ({ id: 'm1', type: 'text', content: '確認しました', sender: { id: 'u-cc' }, ...over });
const bots = new Set(['bot-1']);

describe('readAloudText — 読み上げる本文を返す (読まないときは null)', () => {
  test('★★ 選んだ送り主の文字の投稿は、その本文を返す', () => {
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg(), bots)).toBe('確認しました');
  });

  test('★★ 設定が無い・空なら読まない (今までどおり)', () => {
    expect(readAloudText(null, msg(), bots)).toBeNull();
    expect(readAloudText({}, msg(), bots)).toBeNull();
    expect(readAloudText({ tts_read_senders: [] }, msg(), bots)).toBeNull();
  });

  test('★ 選んでいない送り主は読まない', () => {
    expect(readAloudText({ tts_read_senders: ['u-other'] }, msg(), bots)).toBeNull();
  });

  test('★ 文字の投稿だけ (音声・画像・system は読まない)。type が無い便は文字として扱う', () => {
    for (const type of ['voice', 'image', 'file', 'system', 'form']) {
      expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ type }), bots)).toBeNull();
    }
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ type: undefined }), bots)).toBe('確認しました');
  });

  test('★★ アシスタント自身の投稿は、選ばれていても読まない (投稿した所で読んでいるので 2 回鳴る)', () => {
    expect(readAloudText({ tts_read_senders: ['bot-1'] }, msg({ sender: { id: 'bot-1' } }), bots)).toBeNull();
  });

  test('★ 先頭の宛先は読まない (いくつ並んでいても)', () => {
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ content: '@cc-support @cc-organon 見ました\n2 行目 @cc-x はそのまま' }), bots))
      .toBe('見ました\n2 行目 @cc-x はそのまま');
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ content: '@アシスタント\n調べて' }), bots)).toBe('調べて');
  });

  test('本文が空・宛先だけなら読まない', () => {
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ content: '' }), bots)).toBeNull();
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ content: null }), bots)).toBeNull();
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ content: '@cc-tealus' }), bots)).toBeNull();
  });

  test('★ 設定の形がおかしい (並びでない・文字でないものが混じる) ときは、読めるものだけ見る', () => {
    expect(readAloudText({ tts_read_senders: 'u-cc' as unknown as string[] }, msg(), bots)).toBeNull();
    expect(readAloudText({ tts_read_senders: [1, null, 'u-cc'] as unknown as string[] }, msg(), bots)).toBe('確認しました');
  });

  test('送り主が分からない便は読まない', () => {
    expect(readAloudText({ tts_read_senders: ['u-cc'] }, msg({ sender: undefined }), bots)).toBeNull();
  });
});
