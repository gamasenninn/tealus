/**
 * 組織の言葉の表 (organon と語彙) を、この依頼に載せるかを決める (2026-12-04 性能の改善ループ 2 周目 C、小野さん判断)。
 *
 * ★ 以前はどの依頼にも毎回 約 1.1 万トークン載っていた (私たちの指示文の 75%。「今日は何日?」にも載る)。
 *   効くのは、社内 DB を引くとき (言葉 ↔ 列の値) と、音声・画像・帳票から名前を読むとき (別名 → 正規名)。
 * ★ 部屋ごとに人が設定する形にしない (設定し忘れた部屋で黙って精度が落ちる)。依頼ごとに、見えている事実で決める。
 * ★ 迷う形は載せる側に倒す。載せ過ぎは遅くなるだけだが、載せ忘れは名前の読み違いになる。
 * ★ ここで決めるのは通常の依頼 (dispatcher の Light / Deep) だけ。委譲・統合・声の会話は今までどおり毎回載せる。
 */

/** 中身に名前や業務の言葉が出やすい投稿の種類 */
const MEDIA_TYPES = new Set(['voice', 'video', 'image', 'file']);
/** 依頼文に出たら載せる語 */
const HINT = /議事録|業務記録|日報|文字起こし|文字おこし|書き起こし|書きおこし|読み取|名刺|帳票|伝票|OCR|音声|動画|録音|画像|写真|PDF|スキャン|要約|まとめ|朝礼|終礼|無線|通話|DB|データベース|検索して|調べて/i;

export interface KnowledgeNeedInput {
  /** 部屋に道具 (社内 DB など) が足してあるか */
  hasRoomTools: boolean;
  /** 直近の投稿の種類。読めなかったときは null */
  recentTypes: string[] | null;
  /** 依頼が返信の形か */
  isReply: boolean;
  /** 依頼の投稿に添付があるか */
  requestHasMedia: boolean;
  /** 依頼文 */
  text: string;
}

export function needsKnowledge(input: KnowledgeNeedInput): boolean {
  if (process.env.AGENT_KNOWLEDGE_ALWAYS === '1' || process.env.AGENT_KNOWLEDGE_ALWAYS === 'true') return true;
  if (input.hasRoomTools || input.isReply || input.requestHasMedia) return true;
  if (input.recentTypes === null) return true;
  if (input.recentTypes.some((t) => MEDIA_TYPES.has(t))) return true;
  // DB の話なら (DB 用の表を載せるので) 言葉の表は載せる
  return HINT.test(input.text) || DB_HINT.test(input.text);
}

/** 依頼文に出たら、社内 DB 用の表も載せる語 (DB そのものと、表に載っている業務の数字の語) */
const DB_HINT = /DB|データベース|SQL|売上|売約|仕切|粗利|買取|納品|在庫|仕入|集計/i;

/**
 * 社内 DB 用の表 (organon: 業務の語 ↔ 列の値。約 1.4 万字) も載せるか (2026-12-05 小野さん判断)。
 *
 * ★ 言葉の表は 2 つある。別名 → 正規名 (人名・メーカー名) は名前を読むときに要るので needsKnowledge が決める。
 *   社内 DB 用の表が効くのは DB を引くときだけなのに、朝礼の議事録や画像の文字おこしにも毎往復載っていた (読む量の約 24%)。
 * ★ needsKnowledge が false なら、こちらも見ない (言葉の表ごと載せない)。呼ぶ側は「needsKnowledge かつ needsDbKnowledge」で載せる。
 * ★ 部屋に道具が足してあれば載せる (社内 DB の道具かどうかまでは見ない = 載せる側に倒す)。
 */
export function needsDbKnowledge(input: KnowledgeNeedInput): boolean {
  if (process.env.AGENT_KNOWLEDGE_ALWAYS === '1' || process.env.AGENT_KNOWLEDGE_ALWAYS === 'true') return true;
  if (input.hasRoomTools) return true;
  return DB_HINT.test(input.text);
}
