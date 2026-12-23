/**
 * ★ 12-23 文字は Glimmer・画像の便だけ Gemma (docs/18 §6.11、小野さん 15:31「A」)
 *
 * - LH_LOCAL_VISION_MODEL が無ければ今までどおり (LH_LOCAL_MODEL 1 つ・目は LH_LOCAL_VISION)
 * - あれば、画像の依頼の便は最初から最後まで LH_LOCAL_VISION_MODEL で、目を付ける。それ以外は LH_LOCAL_MODEL で、目は付けない
 * - 見分けは imageRequirement と同じ言葉 (言い直しの元の依頼も含めて見る askOrAll)
 */
import { modelChoice, LOCAL_MODEL, imageRequirement } from '../../src/lh/localRun.mts';

const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;

describe('modelChoice (docs/18 §6.11)', () => {
  test('LH_LOCAL_VISION_MODEL が無ければ今までどおり', () => {
    expect(modelChoice('12月16日の画像の文字おこし', env({ LH_LOCAL_MODEL: 'glimmer', LH_LOCAL_VISION: '1' }))).toEqual({ model: 'glimmer', vision: true });
    expect(modelChoice('売上を教えて', env({ LH_LOCAL_MODEL: 'glimmer', LH_LOCAL_VISION: '1' }))).toEqual({ model: 'glimmer', vision: true });
    expect(modelChoice('売上を教えて', env({}))).toEqual({ model: LOCAL_MODEL, vision: false });
    expect(modelChoice('この写真', env({ LH_LOCAL_VISION_MODEL: '  ' }))).toEqual({ model: LOCAL_MODEL, vision: false });   // 空白だけは無いと同じ
  });

  test.each(['12月16日の画像投稿の文字おこし', 'この写真の値段', 'スクショを読んで', 'スクリーンショットの表'])('★ 画像の依頼 (%s) は画像のモデルで、目を付ける', (req) => {
    expect(modelChoice(req, env({ LH_LOCAL_MODEL: 'glimmer', LH_LOCAL_VISION_MODEL: 'gemma' }))).toEqual({ model: 'gemma', vision: true });
  });

  test('★ 画像でない依頼は文字のモデルで、目は付けない (LH_LOCAL_VISION=1 でも)', () => {
    expect(modelChoice('12月18日の売上', env({ LH_LOCAL_MODEL: 'glimmer', LH_LOCAL_VISION_MODEL: 'gemma', LH_LOCAL_VISION: '1' }))).toEqual({ model: 'glimmer', vision: false });
  });

  test('文字のモデルが無ければ既定の名前 (画像のモデルだけ設定した場合)', () => {
    expect(modelChoice('売上', env({ LH_LOCAL_VISION_MODEL: 'gemma' }))).toEqual({ model: LOCAL_MODEL, vision: false });
  });

  test('見分けは imageRequirement と同じ (前置きの画像の言葉では替えない・質問の行で見る)', () => {
    const e = env({ LH_LOCAL_MODEL: 'glimmer', LH_LOCAL_VISION_MODEL: 'gemma' });
    const textQ = '直近の投稿: [画像] 納品機の写真\nユーザーの質問: 12月の売上は？';
    const imgQ = '直近の投稿: 売上の話\nユーザーの質問: さっきの写真の金額は？';
    expect(imageRequirement(textQ, true)).toBeUndefined();
    expect(modelChoice(textQ, e)).toEqual({ model: 'glimmer', vision: false });
    expect(imageRequirement(imgQ, true)).toBeDefined();
    expect(modelChoice(imgQ, e)).toEqual({ model: 'gemma', vision: true });
  });
});
