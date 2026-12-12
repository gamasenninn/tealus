/**
 * 文字起こしの版を 1 つ積む (voice_transcriptions)。
 *
 * ★ リファクタリングループ 4 (11-30): 手直し (PUT)・やり直し (retranscribe)・機械の文字起こし (bot) の 3 か所が
 *   「MAX(version) を読む → +1 で INSERT」を別々の 2 回の問い合わせで書いていた。版には一意の決まりが無いので、
 *   同時に来ると同じ版が 2 つできうる (「最新の版」がどちらか決まらない。本番で起きたかは数えていない)。
 *   ここでは投稿の行を掴んで (FOR NO KEY UPDATE。既読・反応など投稿を指す行の追加は止めない) から数えるので、同じ投稿への積み上げは順に並ぶ。
 */
import { pool } from '../db/pool.mts';

export interface TranscriptionVersionRow {
  message_id: string; version: number; raw_text: string | null; formatted_text: string | null; status: string;
}

type NewVersion = { status: 'pending' | 'done'; editedBy: string; rawText?: string | null; formattedText?: string | null };

/** ★ 改善ループ 162: 最新の版が途中 (10 分以内) なら積まずに null。確かめは行を掴んだ後 = 同時に押しても 2 本にならない */
const BUSY_SQL = `SELECT 1 FROM voice_transcriptions
  WHERE message_id = $1 AND version = (SELECT max(version) FROM voice_transcriptions WHERE message_id = $1)
    AND status IN ('pending', 'transcribing', 'formatting') AND created_at > now() - interval '10 minutes'`;

export async function insertTranscriptionVersion(messageId: string, row: NewVersion): Promise<TranscriptionVersionRow>;
export async function insertTranscriptionVersion(messageId: string, row: NewVersion, opts: { refuseIfBusy: true }): Promise<TranscriptionVersionRow | null>;
export async function insertTranscriptionVersion(
  messageId: string,
  row: NewVersion,
  opts: { refuseIfBusy?: boolean } = {},
): Promise<TranscriptionVersionRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM messages WHERE id = $1 FOR NO KEY UPDATE', [messageId]);
    if (opts.refuseIfBusy && (await client.query(BUSY_SQL, [messageId])).rows.length > 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const { rows } = await client.query<TranscriptionVersionRow>(
      `INSERT INTO voice_transcriptions (message_id, version, raw_text, formatted_text, status, edited_by)
       SELECT $1, COALESCE(MAX(version), 0) + 1, $2, $3, $4, $5 FROM voice_transcriptions WHERE message_id = $1
       RETURNING message_id, version, raw_text, formatted_text, status`,
      [messageId, row.rawText ?? null, row.formattedText ?? null, row.status, row.editedBy]);
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
