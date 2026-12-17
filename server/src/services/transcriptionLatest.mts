/**
 * 「最新の文字起こし」(その投稿の voice_transcriptions のうち版のいちばん大きい行) を引く形を 1 か所に
 * (構造的なレビュー 1 回目の 9、2026-12-02 小野さん「改善ループで」)。
 *
 * ★ 同じ意味の SQL が 10 か所に写しで書かれていた (1 件・まとめて・一覧に添える の 3 つの形)。
 *   版の決まりを変えるときは、ここだけ直す。transcriptionLatestOneShape.test.mts が写しを見張る
 * ★ 意味の違う問いはここに入れない (それぞれの場所に名前付きで残す):
 *   - 最新の「済んだ」版 (bot の文字起こしの置き場、status = 'done')
 *   - 人が直した最新の版 (roomExamples・voiceAddress、edited_by で絞る)
 *   - MAX(version) で比べる形 (formatting・transcriptionRecovery・botSearchQuery。版が重なると 2 行返りうる)
 */
import { pool } from '../db/pool.mts';

export interface LatestTranscriptionRow {
  message_id: string;
  version: number;
  raw_text: string | null;
  formatted_text: string | null;
  status: string;
}

type Queryable = { query: <R = unknown>(sql: string, params: unknown[]) => Promise<{ rows: R[] }> };

/** 1 件: その投稿の最新の版。無ければ null */
export async function getLatestTranscription(messageId: string, db: Queryable = pool as unknown as Queryable): Promise<LatestTranscriptionRow | null> {
  const { rows } = await db.query<LatestTranscriptionRow>(
    `SELECT message_id, version, raw_text, formatted_text, status
       FROM voice_transcriptions WHERE message_id = $1 ORDER BY version DESC LIMIT 1`,
    [messageId]);
  return rows[0] ?? null;
}

/**
 * まとめて: 音声メッセージ群の最新版を 1 回で引く (11-26 小野さん判断 Q3、以前は 1 件ずつ)。$1 = message id の配列。
 * ★ どのメッセージの行かは __message_id で返す。道は取り出して捨てる (返す列は #219 の細かさのまま)
 */
export function latestTranscriptionsQuery(selectList: string): string {
  return `SELECT DISTINCT ON (message_id) message_id AS __message_id, ${selectList}
     FROM voice_transcriptions
     WHERE message_id = ANY($1::uuid[])
     ORDER BY message_id, version DESC`;
}

/**
 * 一覧に添える: 投稿の表 (別名 msgAlias) に最新版の列 (既定は formatted_text・raw_text) を vt としてつなぐ。音声の投稿だけ
 */
export function latestTranscriptionLateral(msgAlias: string, columns = 'formatted_text, raw_text'): string {
  return `LEFT JOIN LATERAL (
       SELECT ${columns} FROM voice_transcriptions
       WHERE message_id = ${msgAlias}.id ORDER BY version DESC LIMIT 1
     ) vt ON ${msgAlias}.type = 'voice'`;
}
