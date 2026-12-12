/**
 * 読み上げの配信に「書いた人」を添える (2026-12-12 改善ループのフォーム 7 番 A。docs/07 §3.4)
 * 画面は、書いた人が自分なら読まない。形の違うものは添えない (今までどおり読む)
 */
import { ttsAuthorField } from '../../src/utils/ttsAuthor.mts';

describe('ttsAuthorField', () => {
  const id = '11111111-1111-4111-8111-111111111111';

  test('利用者の id の形なら author_id として添える', () => {
    expect(ttsAuthorField(id)).toEqual({ author_id: id });
  });

  test('無い・形が違うものは添えない', () => {
    for (const v of [undefined, null, '', 'abc', 123, { id }, `${id} `]) {
      expect(ttsAuthorField(v)).toEqual({});
    }
  });
});
