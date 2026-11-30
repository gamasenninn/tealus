/**
 * #327 変換辞書 repository — dictionary_terms / dictionary_aliases への素の行アクセス。
 *
 * 責務はデータアクセスに限定する。precedence(manual>auto>imported) やパラダイムモードの
 * 裁定は loader 段の責務（ここには焼き込まない）。肝は upsertAlias の tombstone 尊重 + count 加算。
 */
import { pool } from '../db/pool.mts';
import { escapeLike } from './searchSnippet.mts';

/** dictionary_terms / dictionary_aliases の source (DB CHECK 制約と同一) */
export type DictionarySource = 'organon' | 'manual' | 'auto';
/** dictionary_terms.status (DB CHECK 制約と同一) */
export type DictionaryTermStatus = 'active' | 'rejected';
/** dictionary_aliases.status (024 で 'pending' 追加済み) */
export type DictionaryAliasStatus = 'active' | 'pending' | 'rejected';

/** dictionary_terms の行 */
export interface DictionaryTermRow {
  id: string;
  term: string;
  category: string;
  reading: string | null;
  description: string | null;
  source: DictionarySource;
  status: DictionaryTermStatus;
  created_at: Date;
  updated_at: Date;
  /** ★ #569 最後に upsert (= 取り込み) に出てきた時刻。撤去の基準線はこちらで測る (updated_at は中身の変更だけ) */
  seen_at?: Date | null;
}

/** dictionary_aliases の行 */
export interface DictionaryAliasRow {
  id: string;
  term_id: string;
  alias: string;
  source: DictionarySource;
  status: DictionaryAliasStatus;
  count: number;
  created_at: Date;
  updated_at: Date;
}

export interface UpsertTermInput {
  term: string;
  category?: string;
  reading?: string | null;
  description?: string | null;
  source?: DictionarySource;
  status?: DictionaryTermStatus;
}

/**
 * term を term 文字列で upsert。reading / description は COALESCE で「null なら既存を消さない」。
 * （import が null-reading を持ってきても手動で入れた読みを消さない安全策）
 *
 * ★ status='rejected'(tombstone) の行は尊重して no-op (#375)。**取り込みが「取り消し」を
 *   上書きしない**ための約束で、`upsertAlias` が最初から持っていたものと同じ。
 *   これが無いと、管理画面で取り消した語が **次の organon 取り込みで黙って active に戻る**
 *   (語側だけ `status = EXCLUDED.status` で無条件に上書きしていた)。
 *   ★ 人間が明示的に戻すときは `setTermStatus` を使う (そちらは tombstone を見ない)。
 */
export async function upsertTerm({ term, category = 'other', reading = null, description = null, source = 'manual', status = 'active' }: UpsertTermInput): Promise<DictionaryTermRow> {
  const { rows } = await pool.query<DictionaryTermRow>(
    `INSERT INTO dictionary_terms (term, category, reading, description, source, status, seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (term) DO UPDATE SET
       -- ★ #569 中身が同じでも「出てきた」印は打つ (撤去の基準線はこれで測る)
       seen_at     = NOW(),
       category    = EXCLUDED.category,
       reading     = COALESCE(EXCLUDED.reading, dictionary_terms.reading),
       description = COALESCE(EXCLUDED.description, dictionary_terms.description),
       source      = EXCLUDED.source,
       status      = EXCLUDED.status,
       -- ★ #547 中身が変わったときだけ進める。以前は起動のたびの organon 取り込みで全件が起動時刻になっていた
       updated_at  = CASE
         WHEN (dictionary_terms.category, dictionary_terms.reading, dictionary_terms.description,
               dictionary_terms.source, dictionary_terms.status)
              IS DISTINCT FROM
              (EXCLUDED.category, COALESCE(EXCLUDED.reading, dictionary_terms.reading),
               COALESCE(EXCLUDED.description, dictionary_terms.description), EXCLUDED.source, EXCLUDED.status)
         THEN NOW() ELSE dictionary_terms.updated_at END
     WHERE dictionary_terms.status <> 'rejected'
     RETURNING *`,
    [term, category, reading, description, source, status],
  );
  if (rows[0]) return rows[0];
  // DO UPDATE の WHERE が false = tombstone に当たった。現行を返す（呼び出し側は id を使う）
  const existing = await pool.query<DictionaryTermRow>('SELECT * FROM dictionary_terms WHERE term = $1', [term]);
  return existing.rows[0];
}

export async function getTermByName(term: string): Promise<DictionaryTermRow | null> {
  const { rows } = await pool.query<DictionaryTermRow>('SELECT * FROM dictionary_terms WHERE term = $1', [term]);
  return rows[0] || null;
}

export interface UpsertAliasInput {
  termId: string;
  alias: string;
  source?: DictionarySource;
  count?: number;
  status?: DictionaryAliasStatus;
}

/**
 * (term_id, alias) を upsert。既存 active/pending なら count を加算（status は保持）。
 * status='rejected'(tombstone) の行は尊重して no-op（却下が学習で復活しない）。
 * status は INSERT 時のみ適用（既定 'active'。自己成長 hook は 'pending' で入れて後で昇格）。
 */
export async function upsertAlias({ termId, alias, source = 'auto', count = 1, status = 'active' }: UpsertAliasInput): Promise<{ row: DictionaryAliasRow | null; applied: boolean }> {
  const { rows } = await pool.query<DictionaryAliasRow>(
    `INSERT INTO dictionary_aliases (term_id, alias, source, count, status)
     VALUES ($1, $2, $3, $4, $5)
     -- ★ source を SET 句に置かない = organon の pull が既存 alias の来歴を上書きしない。
     --   「書いていないこと」で成り立っている約束なので、足すと静かに壊れる
     --   (人が足した alias が organon 由来に見えるようになる)。
     --   2026-09-01 に実機で依存を確認: canon に 大阪 が入り pull が manual 行に当たったが、
     --   source='manual' / count=7 のまま updated_at だけが動いた (#547 以降は updated_at も動かない)。回帰は dictionaryRepo.test.mts で固定。
     -- ★ 非対称: upsertTerm は source = EXCLUDED.source を持つ (= 上書きする)。
     --   実害は現時点で 0 件だが揃っていない。揃えるかは未決。
     ON CONFLICT (term_id, alias) DO UPDATE SET
       count      = dictionary_aliases.count + EXCLUDED.count,
       -- ★ #547 count が増えたときだけ進める (organon の取り込みは count 0 で来る = 何も変わらない)
       updated_at = CASE WHEN EXCLUDED.count <> 0 THEN NOW() ELSE dictionary_aliases.updated_at END
     WHERE dictionary_aliases.status <> 'rejected'
     RETURNING *`,
    [termId, alias, source, count, status],
  );
  if (rows[0]) return { row: rows[0], applied: true };
  // DO UPDATE の WHERE が false = tombstone に当たった。現行を返して applied=false
  const existing = await pool.query<DictionaryAliasRow>(
    'SELECT * FROM dictionary_aliases WHERE term_id = $1 AND alias = $2',
    [termId, alias],
  );
  return { row: existing.rows[0] || null, applied: false };
}

export async function setAliasStatus(aliasId: string, status: DictionaryAliasStatus): Promise<DictionaryAliasRow | null> {
  const { rows } = await pool.query<DictionaryAliasRow>(
    'UPDATE dictionary_aliases SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *',
    [aliasId, status],
  );
  return rows[0] || null;
}

/** listActiveVocabulary の行 (term + active alias 束) */
export interface ActiveVocabularyRow {
  id: string;
  term: string;
  category: string;
  reading: string | null;
  description: string | null;
  aliases: string[];
}

/**
 * active な term に active な alias を grouped で束ねて返す（loader / seed 用）。
 * rejected の term / alias は除外。alias は count 降順。
 */
export async function listActiveVocabulary(): Promise<ActiveVocabularyRow[]> {
  const { rows } = await pool.query<ActiveVocabularyRow>(
    `SELECT t.id, t.term, t.category, t.reading, t.description,
            COALESCE(
              array_agg(a.alias ORDER BY a.count DESC, a.alias)
              FILTER (WHERE a.id IS NOT NULL AND a.status = 'active'),
              '{}'
            ) AS aliases
     FROM dictionary_terms t
     LEFT JOIN dictionary_aliases a ON a.term_id = t.id
     WHERE t.status = 'active'
     GROUP BY t.id
     ORDER BY t.term`,
  );
  return rows;
}

// --- #327 辞書育成UI (admin レビュー) 用 ------------------------------------

/** listAliasesForReview の行 (alias + term 情報 join) */
export interface AliasReviewRow {
  alias_id: string;
  alias: string;
  source: DictionarySource;
  status: DictionaryAliasStatus;
  count: number;
  updated_at: Date;
  term_id: string;
  term: string;
  category: string;
  reading: string | null;
}

/**
 * 辞書育成レビュー用の別名一覧（term 情報を join）。pending を先頭に。
 * @param opts.scope - auto=自己成長分 / all=全部 / rejected=却下済
 * @param opts.search - term/alias 部分一致
 */
export async function listAliasesForReview({ scope = 'auto', search = '' }: { scope?: 'auto' | 'all' | 'rejected'; search?: string } = {}): Promise<AliasReviewRow[]> {
  const where: string[] = [];
  const params: string[] = [];
  if (scope === 'auto') where.push("a.source = 'auto'");
  else if (scope === 'rejected') where.push("a.status = 'rejected'");
  if (search) {
    params.push(`%${escapeLike(search)}%`);   // ★ リファクタリングループ 17: % _ は文字として
    where.push(`(t.term ILIKE $${params.length} OR a.alias ILIKE $${params.length})`);
  }
  const { rows } = await pool.query<AliasReviewRow>(
    `SELECT a.id AS alias_id, a.alias, a.source, a.status, a.count, a.updated_at,
            t.id AS term_id, t.term, t.category, t.reading
       FROM dictionary_aliases a JOIN dictionary_terms t ON t.id = a.term_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY (a.status = 'pending') DESC, a.updated_at DESC
       LIMIT 500`,
    params,
  );
  return rows;
}

/** 人間が承認 → active に昇格 + source='manual'(請け合い=最上位・import が触れない) */
export async function approveAlias(aliasId: string): Promise<DictionaryAliasRow | null> {
  const { rows } = await pool.query<DictionaryAliasRow>(
    "UPDATE dictionary_aliases SET status = 'active', source = 'manual', updated_at = NOW() WHERE id = $1 RETURNING *",
    [aliasId],
  );
  return rows[0] || null;
}

/** 人間が却下 → rejected(tombstone。source は来歴として保持) */
export async function rejectAlias(aliasId: string): Promise<DictionaryAliasRow | null> {
  const { rows } = await pool.query<DictionaryAliasRow>(
    "UPDATE dictionary_aliases SET status = 'rejected', updated_at = NOW() WHERE id = $1 RETURNING *",
    [aliasId],
  );
  return rows[0] || null;
}

/**
 * ★ 語(term)の状態を明示的に切り替える (#375)。取り消し = 'rejected'。
 *
 * 別名には最初から「却下」があったが**語には無く、一度入れた語を取り消す手段が無かった**
 * (term 本体の編集手段も無いので、打ち間違えた語が 266 語の用語リスト = 音声認識へ渡る
 * 語彙に載り続けた)。`listActiveVocabulary` は既に `status='active'` で絞っているので、
 * rejected にした瞬間に用語リストから外れる。
 *
 * ★ 削除ではなく tombstone にするのは、**なぜ消したかを残す**ため + `upsertTerm` 側の
 *   ガードと対で「取り込みが復活させない」を成立させるため (別名側と同じ形)。
 * ★ この関数は tombstone を見ない = **人間が明示的に戻すのは常に通る**（人間の明示が最上位）。
 */
export async function setTermStatus(termId: string, status: DictionaryTermStatus): Promise<DictionaryTermRow | null> {
  const { rows } = await pool.query<DictionaryTermRow>(
    'UPDATE dictionary_terms SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *',
    [termId, status],
  );
  return rows[0] || null;
}

/** term の読みを上書き(自動 backfill の人間修正。次回以降の音韻ゲートに効く) */
export async function setTermReading(termId: string, reading: string | null): Promise<DictionaryTermRow | null> {
  const { rows } = await pool.query<DictionaryTermRow>(
    'UPDATE dictionary_terms SET reading = $2, updated_at = NOW() WHERE id = $1 RETURNING *',
    [termId, reading],
  );
  return rows[0] || null;
}

/** listTerms の行 (term + 別名数) */
export interface TermListRow {
  id: string;
  term: string;
  category: string;
  reading: string | null;
  description: string | null;
  source: DictionarySource;
  status: DictionaryTermStatus;
  alias_count: number;
}

/** 語(term)一覧。読み/description/category 編集の「語」ビュー用。別名数も返す。 */
export async function listTerms({ search = '' }: { search?: string } = {}): Promise<TermListRow[]> {
  const params: string[] = [];
  let where = '';
  if (search) { params.push(`%${escapeLike(search)}%`); where = 'WHERE t.term ILIKE $1'; }
  const { rows } = await pool.query<TermListRow>(
    `SELECT t.id, t.term, t.category, t.reading, t.description, t.source, t.status,
            COUNT(a.id) FILTER (WHERE a.status <> 'rejected')::int AS alias_count
       FROM dictionary_terms t
       LEFT JOIN dictionary_aliases a ON a.term_id = t.id
       ${where}
       GROUP BY t.id
       ORDER BY t.term
       LIMIT 1000`,
    params,
  );
  return rows;
}

export interface UpdateTermFields {
  reading?: string | null;
  description?: string | null;
  category?: string;
}

/** term の部分更新(reading/description/category)。指定されたフィールドだけ書く。 */
export async function updateTerm(termId: string, fields: UpdateTermFields = {}): Promise<DictionaryTermRow | null> {
  const sets: string[] = [];
  const params: Array<string | null> = [termId];
  for (const key of ['reading', 'description', 'category'] as const) {
    const value = fields[key];
    if (value !== undefined) { params.push(value); sets.push(`${key} = $${params.length}`); }
  }
  if (!sets.length) return null;
  const { rows } = await pool.query<DictionaryTermRow>(
    `UPDATE dictionary_terms SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}
