/**
 * 組織の言葉の表 (organon と語彙) を、要る依頼にだけ載せる (2026-12-04 性能の改善ループ 2 周目 C、小野さん判断)
 *
 * ★ 以前はどの依頼にも毎回 約 1.1 万トークン (私たちの指示文の 75%) 載っていた。「今日は何日?」にも載る。
 *   効くのは、社内 DB を引くとき (言葉 ↔ 列の値) と、音声・画像・帳票から名前を読むとき (別名 → 正規名)。
 *   文字だけのやりとりでは載せない。迷う形 (返信・それらしい語) は載せる側に倒す
 */
import { needsKnowledge, needsDbKnowledge } from '../../src/lib/knowledgeNeed.mts';

const base = { hasRoomTools: false, recentTypes: ['text', 'text'], isReply: false, requestHasMedia: false, text: '今日は何日?' };

describe('needsKnowledge', () => {
  afterEach(() => { delete process.env.AGENT_KNOWLEDGE_ALWAYS; });

  it('★ 文字だけのやりとりでは載せない', () => {
    expect(needsKnowledge(base)).toBe(false);
  });

  it('部屋に道具 (社内 DB など) が足してあれば載せる', () => {
    expect(needsKnowledge({ ...base, hasRoomTools: true })).toBe(true);
  });

  it.each(['voice', 'video', 'image', 'file'])('直近に %s があれば載せる', (type) => {
    expect(needsKnowledge({ ...base, recentTypes: ['text', type] })).toBe(true);
  });

  it('依頼の投稿に添付があれば載せる', () => {
    expect(needsKnowledge({ ...base, requestHasMedia: true })).toBe(true);
  });

  it('★ 返信の形の依頼には載せる (返信先が直近 10 件より古い動画のことがある)', () => {
    expect(needsKnowledge({ ...base, isReply: true })).toBe(true);
  });

  it.each(['朝礼の議事録を作って', '文字起こしして', 'この名刺を登録', '帳票を読み取って', '書き起こしをお願い', '在庫を DB で調べて', '音声の内容をまとめて'])(
    '依頼文にそれらしい語があれば載せる: %s', (text) => {
      expect(needsKnowledge({ ...base, text })).toBe(true);
    });

  it('★ 直近が読めなかったとき (種類が分からない) は載せる (分からないときは今までどおり)', () => {
    expect(needsKnowledge({ ...base, recentTypes: null })).toBe(true);
  });

  it('★ 改善ループ 148: 画像・写真・PDF を読む依頼、ひらがなの「文字おこし」でも載せる (本番で「画像投稿の文字おこし」が語の一覧に無かった)', () => {
    for (const text of ['画像投稿の文字おこしをして', 'この写真の名前を読んで', 'PDF の中身を見て', 'スキャンした紙を読んで',
      // 読んでまとめる依頼は、対象が別の部屋・10 件より前の音声・文字で届く文字起こしでも名前が出る
      '昨日の朝礼をまとめて', '業務メモの無線を要約して', '今週の通話の一覧を作って',
      // 改善ループ 152: 議事録の決まり (言葉の表と一緒に付く) の対象は「議事録 / 業務記録」。業務記録・日報でも載せる
      '今日の業務記録を作って', '日報にして']) {
      expect(needsKnowledge({ ...base, text })).toBe(true);
    }
  });

  describe('社内 DB 用の表 (organon) は、DB の話のときだけ (12-05 小野さん判断)', () => {
    // 言葉の表は 2 つ: 別名 → 正規名 (人名・メーカー名。名前を読むときに要る) と、社内 DB 用 (業務の語 ↔ 列の値。約 1.4 万字)。
    // 朝礼の議事録や画像の文字おこしには DB 用の表は要らないのに、毎往復載っていた (読む量の約 24%)
    it('★ 部屋に道具 (社内 DB など) が足してあれば載せる', () => {
      expect(needsDbKnowledge({ ...base, hasRoomTools: true })).toBe(true);
    });

    it('★ 依頼文に DB・業務の数字の語があれば載せる', () => {
      for (const text of ['社内DBで調べて', '今月の売上を教えて', '在庫を検索して', '売約の一覧', '粗利は?', 'SQL で引いて']) {
        expect(needsDbKnowledge({ ...base, text })).toBe(true);
      }
    });

    it('★ 議事録・画像の文字おこし・あいさつでは載せない (別名の表は needsKnowledge が決める)', () => {
      for (const text of ['朝礼の議事録を作って', '画像投稿の文字おこしをして', '今日は何日?']) {
        expect(needsDbKnowledge({ ...base, text, recentTypes: ['video', 'image'] })).toBe(false);
      }
    });

    it('AGENT_KNOWLEDGE_ALWAYS=1 なら、いつも載せる', () => {
      process.env.AGENT_KNOWLEDGE_ALWAYS = '1';
      expect(needsDbKnowledge(base)).toBe(true);
    });
  });

  it('AGENT_KNOWLEDGE_ALWAYS=1 なら、いつも載せる (以前の動きに戻す)', () => {
    process.env.AGENT_KNOWLEDGE_ALWAYS = '1';
    expect(needsKnowledge(base)).toBe(true);
  });
});
