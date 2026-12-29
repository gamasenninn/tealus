/**
 * #439 — エージェントに渡す知識の配線を、宣言表で 1 か所に置く。
 *
 * ★ **結線済み。** `partsFor` を呼んでいるのは 4 経路:
 *   `webhook/dispatcher.mts` (Deep / 委譲 / 統合) / `agents/light.mts` (v1) /
 *   `agents/lightV2.mts` / `routes/voiceChat.mts` (会話モード)。
 *
 * ★★★★ **2026-09-18 訂正**: ここには Step 1 当時の「★ まだ誰も呼ばない。この段階では
 *   挙動を 1 byte も変えない」が残っていた。★ Step 2/3 で結線した後も直していなかったため、
 *   **この file を読んだ側が「表は使われていない」と誤読した** (実際に 1 件起きた)。
 *   ★★ すぐ下の「表は契約であって現状ではない」という警告の **隣に、古い現状説明が同居**
 *   していたのが質の悪いところ。★★★ **注意書き自体も古くなる。**
 *
 * ## なぜ要るか
 *
 * 配線が 2 流派に割れている:
 *   - **agent が自分で読む** … Light v1 / Light v2
 *   - **呼び出し側が組む**   … dispatcher (Deep / 委譲 / 統合) / 会話モード
 * 片方の流派で新しい入口を作ると、もう片方の規律が効かない。**実績が 2 件ある**:
 *   - #437 会話モードだけ organon も語彙も受け取っていなかった (2026-09-13 に発覚)
 *   - `synthesize` の Deep Codex 分岐が `buildDeepPrompt` を通らない (同日、調査中に発覚) → ★ Step 2 で解消
 *
 * ## 表は「契約」であって「現状」ではない
 *
 * ★★ **現状を書いてはいけない。** 取り残しを `use: false` で書くと、**取り残しが仕様に化ける**。
 *   現状は Step 0 の特性化テスト (`promptAssembly.test.mts`) が押さえている。
 *   契約と現状のズレは `KNOWN_GAPS` に明示し、件数をテストで固定する。
 *
 * ## 「どう並べるか」は共通化しない
 *
 * ★ 経路ごとに要件が本当に違う —— Deep は user prompt の末尾に concat / Light は system prompt /
 *   会話モードは **セッションの安定接頭辞** (途中で変わると Realtime のセッションが崩れる)。
 *   **文字列連結まで共通化すると壊れる。** ここで決めるのは「何を渡すか」だけ。
 */

/** 渡しうる知識の部品。★ ここに 1 つ足すと、全経路の profile が埋まっていないと型が通らない。 */
export const PART_IDS = ['system', 'roomPrompt', 'memory', 'organon', 'vocab'] as const;
export type PartId = (typeof PART_IDS)[number];

/** 入口。★ docs/07 と #439 の地図に載っているものを全部並べる (表に無い経路が取り残しになる)。 */
export type RouteId =
  | 'lightV1'
  | 'lightV2'
  | 'deep'
  | 'delegateLightV2'
  | 'delegateDeep'
  | 'synthesize'
  | 'conversation'
  // ★ 12-18 LH 段階 4 (docs/18 §7.0.2): CLI の --local。③ を手元の Ollama で。本番の入口ではない (試験だけ)
  | 'lhLocal'
  // ★ 12-30 LH が部屋の指示・記憶・語彙も読む形 (LH_LOCAL_ROOM_KNOWLEDGE=1、docs/18 §4.11)。札の部屋・/lh・差し替え口 lh・CLI の --local
  | 'lhLocalRoom';

/**
 * 使うか / 使わないか。★ **外すなら理由が要る。**
 * 「× は意図か忘れか」を docs/07 の散文から型へ昇格させるのが、この表の主目的。
 */
export type Decision = { use: true } | { use: false; reason: string };

type Profile = Record<PartId, Decision>;

const LIGHT_V2: Profile = {
  system: { use: true },
  roomPrompt: { use: true },
  memory: { use: true },
  organon: { use: true },
  vocab: { use: true },
};

const DEEP: Profile = {
  // ★ Deep は自前の前置き (MCP ツールの使い方 + organon 記法の指示) を持つ。
  //   Light の指示文 (道具の細かい使い方) を重ねると指示が二重になるので、`system` は使わない。
  //   ★★ ただし「どの経路にも共通の決まり」と今日の日付は Deep にも要る。それは部品の表の外で、
  //     `buildDeepPrompt` が `lib/coreRules.mts` から必ず入れる (2026-12-04 監査 6。以前は Deep に 1 つも渡っていなかった)
  system: { use: false, reason: 'Deep は自前の前置きを持つ。Light の道具の使い方を重ねると二重になる (共通の決まりは coreRules から別に入る)' },
  roomPrompt: { use: false, reason: 'ルーム固有 prompt は Light 系の仕組み。Deep は未対応' },
  // ★ 意図的に外している。Deep は get_messages で自分で履歴を取りに行く前提。
  memory: { use: false, reason: 'Deep は get_messages で自分で履歴を取る (#295 以来の設計)' },
  organon: { use: true },
  vocab: { use: true },
};

/**
 * ★ 統合 (synthesize) の契約。**現状は organon / vocab が入っていない** が、
 *   ここには「入るべき」を書く。ズレは KNOWN_GAPS 側に出す。
 */
const SYNTHESIZE: Profile = {
  system: { use: false, reason: '統合は自前の前置きを持つ (Deep と同じ理由)' },
  roomPrompt: { use: false, reason: '複数ルームの結果を編むので、単一ルームの prompt は当たらない' },
  memory: { use: false, reason: '各ルームの結果が入力なので、別途の履歴は要らない' },
  // ★ 固有名詞は「編む」段でも出る。各室の結果に崩れた語が残っていれば、統合文にも残る。
  organon: { use: true },
  vocab: { use: true },
};

const CONVERSATION: Profile = {
  // ★ 会話モードは Realtime のセッション instructions を使う。Light の system prompt は形が違う。
  system: { use: false, reason: 'Realtime のセッション instructions を使う (形が違う)' },
  roomPrompt: { use: true },
  // ★★ 2026-09-14 に小野さんが「単に忘れていた。入れたほうがよい」と判定。2026-09-27 に配線した。
  memory: { use: true },
  organon: { use: true },
  vocab: { use: true },
};

/**
 * ★ 12-18 LH 段階 4 の 1 周目 (docs/18 §7.0.2)。手元の 8B (gemma4:e4b・枠 32k) に渡す分。
 *   段階 5 (本番の 1 部屋) の前に、部屋の指示・記憶・語彙を足すかを測って決め直す。
 */
const LH_LOCAL: Profile = {
  system: { use: false, reason: 'Light の指示文 (CORE_RULES) は Codex の道具の呼び方で書かれていて Ollama の道具の欄と食い違う。lh/localRun の短い専用の前置きを使う (段階 5 の前に CORE_RULES を切り分ける)' },
  roomPrompt: { use: false, reason: '段階 4 の 1 周目は試験の部屋だけで流す (部屋の指示が無い)。★ 12-30 読む形は lhLocalRoom (LH_LOCAL_ROOM_KNOWLEDGE=1、既定 OFF。本番で ON にするかは測ってから、docs/18 §8 の 22)' },
  memory: { use: false, reason: '依頼に直近 10 件が載っている。記憶は枠 (32k) を食うので、効くかを測ってから入れる (★ 12-30 読む形は lhLocalRoom)' },
  organon: { use: true },
  vocab: { use: false, reason: '1 周目は社内 DB の手引き (organon) の効きだけを見る。語彙は枠を食うので測ってから入れる (★ 12-30 読む形は lhLocalRoom)' },
};

/**
 * ★ 12-30 #701 の 5 (docs/18 §4.11): LH_LOCAL_ROOM_KNOWLEDGE=1 のときの LH。v2 と同じ部屋の指示・記憶・語彙を読む。
 *   長さの上限と並べ方は lh/roomKnowledge.mts (ここで決めるのは「何を渡すか」だけ)
 */
const LH_LOCAL_ROOM: Profile = {
  system: LH_LOCAL.system,   // ★ 外す理由は lhLocal と同じ (同じ object を指して、片方だけ直る事故を防ぐ)
  roomPrompt: { use: true },
  memory: { use: true },
  organon: { use: true },
  vocab: { use: true },
};

export const PROFILES: Record<RouteId, Profile> = {
  lightV1: LIGHT_V2, // ★ v1 と v2 で配線は同じ (実装が別なだけ)
  lightV2: LIGHT_V2,
  deep: DEEP,
  // ★ 委譲は本体へ合流する。**同じ object を指す**ことで、片方だけ直る事故を構造的に防ぐ。
  delegateLightV2: LIGHT_V2,
  delegateDeep: DEEP,
  synthesize: SYNTHESIZE,
  conversation: CONVERSATION,
  lhLocal: LH_LOCAL,
  lhLocalRoom: LH_LOCAL_ROOM,
};

/** その経路で実際に渡す部品。 */
export function partsFor(route: RouteId): PartId[] {
  const profile = PROFILES[route];
  return PART_IDS.filter((p) => profile[p].use);
}

/**
 * 契約と現状のズレ。★ **直すまで消さない。直したら消す。**
 *
 * 件数をテストで固定しているので、増えれば「新しい取り残しが入った」、
 * 減れば「直った」で、どちらもテストが落ちて人に気づかせる。
 */
export interface KnownGap {
  route: RouteId;
  missing: PartId[];
  /** 意図か忘れか。★ 判定せずに置かない。 */
  verdict: 'intent' | 'oversight';
  evidence: string[];
  /** ★ 覆る条件。書けない判定は判定ではない。 */
  overturnedIf: string;
  /** ★ 直す順番に制約があるなら書く (★★ 測定条件を壊す変更は、測り終える前に入れない)。 */
  note?: string;
  issue: string;
}

export const KNOWN_GAPS: KnownGap[] = [
  // ★ synthesize は #439 Step 2 (2026-09-14)、会話モードの memory は 2026-09-27 に解消済み。**行ごと消した。**
  //   直ったズレを「直った」と書いて残すと、一覧が「未解決の一覧」でなくなる。
  //   経緯は commit と #439 に残っている。
];
