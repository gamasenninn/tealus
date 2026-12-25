/**
 * #331 organon dock: organon.ttl (RDF 公開契約) → 辞書射影 (pure)。
 *
 * Option 1: organon dock は proper noun のみを運ぶ。
 *   - `a org1:Role`         → category='person'
 *   - `a org1:Organization` → vendorClass が maker/manufacturer/parts_supplier なら 'vendor'、他は 'organization'
 *   - ★ #559 `a org1:Location` → category='place'。別名は聞き崩れだけ (語と包含関係にある略・正式名は落とす)
 *     (10-10 の試し: 略・正式名を「転写ブレ例」として渡すと「日光市 → 日光」のように正しい書き方から字を消した)
 *   - ★ #559 同じ別名が 2 つ以上の語に付くときは、どの語にも取り込まない (8 月の 岡山 と同じ二重帰属の害)
 *   - Shared-kernel は保留 (#559。補正段に載る category で測ってから)
 *   - status='confirmed' のみ (deprecated/candidate は除外)
 *   - term = rdfs:label / aliases = org1:alias (複数)
 * product/place/term 等の汎用・別種語彙は organon の責務外 (base/manual に残す)。
 *
 * owlrl 導出 triple (推移的 escalation・sameAs 反射) は契約 export に含まれない前提だが、
 * 射影は Role/Organization + status で絞るため、混じっていても無視される。
 */
import { Parser } from 'n3';
import { stripHonorific } from '../../shared/honorific.mts';

const ORG = 'https://tealus.local/organon/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';

/** vendorClass → dict category (すべて CORRECTION_CATEGORIES 内に落とす) */
const VENDOR_CLASSES = new Set(['maker', 'manufacturer', 'parts_supplier']);

export interface ProjectedTerm {
  term: string;
  category: string; // 'person' | 'vendor' | 'organization' | 'place'
  aliases: string[];
}

interface SubjectAcc {
  type?: string;
  label?: string;
  status?: string;
  vendorClass?: string;
  aliases: string[];
  // ★ docs/15 §3.5 (2026-12-26、organon v0.7): 聞き違い・言い換え・行き先・混同注意
  hidden?: string[];
  alt?: string[];
  replaceTo?: string;
  replacements?: string[]; // 空ノードの id
  heard?: string;
  to?: string;
  confusableMembers?: string[];
}

/**
 * 敬称の規則 (#381) は `shared/honorific.mts` に置いてある (12-15 に server/src/services から移した)。
 *
 * ★ 2026-09-24 にここから出した。**畳んだ側 (ここ) と引く側 (agent-server の
 *   `confirmMarks.mts`) で同じ規則を使うため。** ★★ 同じ表を 2 か所に置くと、
 *   片方に敬称を足したときに静かにずれる。
 * ★★★★★ **あちらから このファイルを import させない。** ここは `n3` を読むので、
 *   agent-server の CI ジョブ (server の node_modules が無い) で
 *   `TS2307: Cannot find module 'n3'` になる (2026-09-24 に 5 回 赤にした)。
 */

/**
 * 冗長な alias を畳む (#381)。**落とすだけで、新しい語は 1 つも作らない。**
 *
 * ```
 * ① 恒等                  alias == term                     → 落とす
 * ①' 敬称を外すと term      田島さん (term=田島)             → 落とす
 * ②  素の形が別行にある      タジマ がある上での タジマさん         → 落とす
 * ★③ 素の形が無い敬称つき    甲さん/甲ちゃん (term=甲野)          → ★ 残す
 * ```
 *
 * ★ ③ を残す理由: 一律に敬称を剥がすと `甲さん` → `甲` になり、**「甲板」「甲高い」まで
 *   巻き込む**。安全な規則は「敬称を剥がす」ではなく **「素の形が既に別行にあるときだけ、
 *   敬称つきの行を落とす」**。これなら新しく短い alias は 1 つも生まれない。
 *
 * ★ 判定は **元の集合**に対して行う (畳みながら判定すると並び順で結果が変わる)。
 *
 * ★ organon 側 (`org1:alias`) には触れない。あちらでは呼び名が identity 情報で、
 *   冗長なのは「STT 補正」という消費者から見たときだけ (issue #381 / 2026-08-21 の相互の約束)。
 */
function foldRedundantAliases(term: string, aliases: string[]): string[] {
  const original = new Set(aliases);
  return aliases.filter((a) => {
    if (a === term) return false;                       // ①
    const bare = stripHonorific(a);
    if (bare === null) return true;                     // 敬称なし → 残す
    if (bare === term) return false;                    // ①'
    return !original.has(bare);                         // ② 素の形があるなら落とす
  });
}

/**
 * ttl を subject 単位にまとめる。★ 射影と「全 kind の表層」で **同じ読み方**を使うために切り出した
 * (2026-09-15)。★★ 2 か所で別々に parse すると、片方だけ述語を足したときに静かにずれる。
 */
function parseSubjects(ttl: string): Map<string, SubjectAcc> {
  const quads = new Parser().parse(ttl);
  const bySubject = new Map<string, SubjectAcc>();
  const acc = (s: string): SubjectAcc => {
    let a = bySubject.get(s);
    if (!a) { a = { aliases: [] }; bySubject.set(s, a); }
    return a;
  };
  for (const q of quads) {
    const s = q.subject.value;
    const p = q.predicate.value;
    const o = q.object.value;
    if (p === RDF_TYPE) acc(s).type = o;
    else if (p === RDFS_LABEL) acc(s).label = o;
    else if (p === `${ORG}status`) acc(s).status = o;
    else if (p === `${ORG}vendorClass`) acc(s).vendorClass = o;
    else if (p === `${ORG}alias`) acc(s).aliases.push(o);
    else if (p === `${SKOS}hiddenLabel`) (acc(s).hidden ??= []).push(o);
    else if (p === `${SKOS}altLabel`) (acc(s).alt ??= []).push(o);
    else if (p === `${ORG}replaceTo`) acc(s).replaceTo = o;
    else if (p === `${ORG}replacement`) (acc(s).replacements ??= []).push(o);
    else if (p === `${ORG}heard`) acc(s).heard = o;
    else if (p === `${ORG}to`) acc(s).to = o;
    else if (p === `${ORG}confusableMember`) (acc(s).confusableMembers ??= []).push(o);
  }
  return bySubject;
}

/** 聞き違い → 行き先 の 1 組 (docs/15 §3.5) */
export interface HeardRule {
  heard: string;
  to: string;
}

/** 整えた後の文に当てる表。guards は「もっと長い正しい語」(この一部として出た聞き違いは直さない) */
export interface HeardFixTable {
  rules: HeardRule[];
  guards: string[];
  skipped: { noTarget: number; badTarget: number; conflict: number; confusable: number; correctWord: number; shortKana: number };
}

/**
 * ★ docs/15 §3.5: organon.ttl → 「聞き違い → 行き先」(純粋な関数)。
 *   - confirmed の項目の skos:hiddenLabel だけ。行き先は org1:replacement の org1:to → 無ければ org1:replaceTo
 *   - 行き先は 正式名・replaceTo・altLabel に限る (organon の健診と同じ)
 *   - 同じ聞き違いで行き先が違えば使わない (組で見る) / 混同注意の同じ組に両方あれば使わない
 *   - guards は正しい側の語 (正式名・言い換え・行き先) だけ。org1:alias は聞き違いが混ざるので入れない
 */
export function buildHeardFixTable(ttl: string): HeardFixTable {
  const bySubject = parseSubjects(ttl);
  const skipped = { noTarget: 0, badTarget: 0, conflict: 0, confusable: 0, correctWord: 0, shortKana: 0 };
  const unusable = new Set<string>();
  const candidates = new Map<string, Set<string>>(); // heard → 行き先の集合
  const guards = new Set<string>();
  const groups: Set<string>[] = [];
  for (const a of bySubject.values()) {
    if (a.type === `${ORG}Confusable` && a.confusableMembers?.length) groups.push(new Set(a.confusableMembers));
  }
  for (const a of bySubject.values()) {
    if (a.status !== 'confirmed') continue;
    const label = (a.label || '').trim();
    if (!label) continue;
    const alt = (a.alt || []).map((x) => x.trim()).filter(Boolean);
    const replaceTo = a.replaceTo?.trim() || undefined;
    for (const g of [label, ...alt, ...(replaceTo ? [replaceTo] : [])]) guards.add(g);
    const allowed = new Set([label, ...alt, ...(replaceTo ? [replaceTo] : [])]);
    const perHeard = new Map<string, string>();
    for (const id of a.replacements || []) {
      const n = bySubject.get(id);
      const heard = n?.heard?.trim();
      const to = n?.to?.trim();
      if (heard && to) perHeard.set(heard, to);
    }
    for (const raw of a.hidden || []) {
      const heard = raw.trim();
      if (!heard) continue;
      const to = perHeard.get(heard) ?? replaceTo;
      // ★ 使えない行き先を持つ聞き違いは、他の項目に行き先があっても落とす (組で見る。どれが正しいか決められない)
      if (!to) { skipped.noTarget += 1; unusable.add(heard); continue; }
      if (!allowed.has(to)) { skipped.badTarget += 1; unusable.add(heard); continue; }
      if (to === heard) continue;
      if (groups.some((g) => g.has(heard) && g.has(to))) { skipped.confusable += 1; unusable.add(heard); continue; }
      guards.add(to);
      if (!candidates.has(heard)) candidates.set(heard, new Set());
      candidates.get(heard)!.add(to);
    }
  }
  const rules: HeardRule[] = [];
  for (const [heard, tos] of candidates) {
    if (tos.size !== 1 || unusable.has(heard)) { skipped.conflict += 1; continue; }
    // ★ 別の項目の正しい語 (正式名・言い換え・行き先) と同じ字なら直さない (正しく書かれた語を壊す)
    if (guards.has(heard)) { skipped.correctWord += 1; continue; }
    // ★ ひらがなだけの 2 字以下は、語の切れ目で守れない (助詞と見分けられない) ので使わない
    if (heard.length <= 2 && /^[\p{Script=Hiragana}ー]+$/u.test(heard)) { skipped.shortKana += 1; continue; }
    rules.push({ heard, to: [...tos][0] });
  }
  // 決定論: 長い聞き違いから (同じ長さは文字順)
  rules.sort((x, y) => y.heard.length - x.heard.length || (x.heard < y.heard ? -1 : x.heard > y.heard ? 1 : 0));
  return { rules, guards: [...guards].sort(), skipped };
}

export function projectOrganonDict(ttl: string): ProjectedTerm[] {
  return dropSharedAliases(projectBeforeSharedDrop(ttl));
}

/** ★ #559 取り込まなかった重なり (外す前の射影で 2 つ以上の語に付いている別名 → 語の一覧)。pull の記録に載せる */
export function sharedAliasesInTtl(ttl: string): Map<string, string[]> {
  return sharedAliasesOf(projectBeforeSharedDrop(ttl));
}

function projectBeforeSharedDrop(ttl: string): ProjectedTerm[] {
  const bySubject = parseSubjects(ttl);
  const out: ProjectedTerm[] = [];
  for (const a of bySubject.values()) {
    if (a.status !== 'confirmed') continue;
    let category: string;
    if (a.type === `${ORG}Role`) category = 'person';
    else if (a.type === `${ORG}Organization`) {
      category = a.vendorClass && VENDOR_CLASSES.has(a.vendorClass) ? 'vendor' : 'organization';
    } else if (a.type === `${ORG}Location`) category = 'place';   // ★ #559
    else continue; // それ以外 (Polyseme / Shared-kernel 等) は organon dock の対象外

    const term = (a.label || '').trim();
    if (!term) continue;
    // alias は重複排除 + 決定論のため sort (順序は辞書用途に無関係)
    const deduped = [...new Set(a.aliases.map((x) => x.trim()).filter(Boolean))].sort();
    // #381 恒等・敬称重複を畳む (organon 側は触らず、消費者側の粒度に合わせる)
    let aliases = foldRedundantAliases(term, deduped);
    // ★ #559 地名の略・正式名 (下野 ⊂ 下野市 / 日光市 ⊃ 日光) は崩れではなく書き方の違い。崩れの例として渡さない
    if (category === 'place') aliases = aliases.filter((x) => !term.includes(x) && !x.includes(term));
    out.push({ term, category, aliases });
  }
  return out;
}

/**
 * ★ #559 同じ別名が 2 つ以上の語に付いていたら、どの語からも外す。
 *   補正段はどちらへ寄せるかを決められず、突き合わせ順で勝手に決まる (8 月の 岡山 → 高山/香山)。
 *   直すのは organon 側 (どちらかに決める)。外したものは sharedAliasesInTtl() で数え、pull の記録に載せる
 */
function dropSharedAliases(terms: ProjectedTerm[]): ProjectedTerm[] {
  const shared = sharedAliasesOf(terms);
  if (!shared.size) return terms;
  return terms.map((t) => ({ ...t, aliases: t.aliases.filter((x) => !shared.has(x)) }));
}

/** 2 つ以上の語に付いている別名 → その語の一覧 */
export function sharedAliasesOf(terms: ProjectedTerm[]): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const t of terms) for (const x of t.aliases) owners.set(x, [...(owners.get(x) || []), t.term]);
  return new Map([...owners].filter(([, v]) => v.length > 1));
}

/**
 * ★ **消費側が 2 つあるので、ものさしを分ける** (2026-09-15)。
 *
 * `projectOrganonDict` は **Role / Organization だけ**を残す —— 辞書テーブル経由の消費者
 * (朝礼 / 本体の補正段) に合わせた粒度で、Location / Polyseme 等は落ちる。
 * ★★ 一方 **通話履歴 (別リポ) は organon.ttl を全 kind 直読み**していて、
 *   Location も Polyseme も prompt に載る。
 *
 * ★★★ 実測 (2026-09-15): 射影の表層 **867** / 全 kind **1,298**。
 *   `鹿沼` `芝駐` `宇都宮` は射影に無い (Location)。
 *   → ★ 通話履歴の訂正を射影の canon で測ると **地名の訂正が丸ごと「canon 外」に落ちる**。
 *   実際 `神山 → 鹿沼` が canon 外として上位に出ていた (14 日で 7 件)。
 *
 * ★★★★ この区別は `correctionLedger.mts` の doc コメントに書いてあったのに、
 *   **実装は射影を選んでいた。** 書いてあることと、していることが違っていた。
 *
 * ★ status は `confirmed` のみ —— 通話履歴側 (`load_organon_aliases.build`) と揃える。
 * ★★ label も表層に入れる。organon の entry は正式名を alias に含めないことがあり、
 *   alias だけ見ると素の正式名が「未収載」に化ける (向こうの実装と同じ判断)。
 */
export function collectConfirmedSurfaces(ttl: string): Set<string> {
  const out = new Set<string>();
  for (const p of parseSubjects(ttl).values()) {
    if (p.status !== 'confirmed') continue;
    const label = (p.label || '').trim();
    if (label) out.add(label);
    for (const a of p.aliases) {
      const t = a.trim();
      if (t) out.add(t);
    }
  }
  return out;
}
