/**
 * 「最新の文字起こし」(版のいちばん大きい行) を引く形は services/transcriptionLatest.mts 1 つで書く
 * (構造的なレビュー 1 回目の 9、2026-12-02 小野さん「改善ループで」)
 *
 * ★ 同じ意味の SQL が 10 か所に写しで書かれていた。版の決まりを変えると全部直すことになり、片方だけ直る
 * ★ 寄せるのは「意味が同じもの」だけ。次は意味が違うので数えない (名前が違う問いとして残す):
 *   - 「最新の済んだ版」(status = 'done' で絞る)・「人が直した最新の版」(edited_by で絞る)・「1 版目」
 *   - MAX(version) で比べる形 (版が重なったときに 2 行返りうるので、LIMIT 1 の形と答えが違いうる)
 */
import fs from 'node:fs';
import path from 'node:path';
import { latestTranscriptionLateral, latestTranscriptionsQuery } from '../../src/services/transcriptionLatest.mts';

const SRC = path.join(import.meta.dirname, '../../src');
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.mts') ? [path.join(dir, e.name)] : []);

/** 絞りの無い「その投稿の最新の版」の形 (空白は詰めて見る) */
const LATEST_ROW = /FROM voice_transcriptions WHERE message_id = (\$1|[a-z]+\.id) ORDER BY version DESC LIMIT 1/;
const LATEST_BATCH = /SELECT DISTINCT ON \(message_id\)[^`]*FROM voice_transcriptions WHERE message_id = ANY\(\$1(::uuid\[\])?\) ORDER BY message_id, version DESC/;

describe('最新の文字起こしは transcriptionLatest.mts 1 つで引く', () => {
  it('★ 同じ意味の SQL の写しが、ほかのファイルに無い', () => {
    const copies = files(SRC)
      .filter((f) => !f.endsWith(path.join('services', 'transcriptionLatest.mts')))
      .filter((f) => {
        const flat = fs.readFileSync(f, 'utf8').replace(/\s+/g, ' ');
        return LATEST_ROW.test(flat) || LATEST_BATCH.test(flat);
      })
      .map((f) => path.relative(SRC, f));
    expect(copies).toEqual([]);
  });

  it('LATERAL の形は今までと同じ SQL (音声の投稿だけにつなぐ)', () => {
    expect(latestTranscriptionLateral('m').replace(/\s+/g, ' ').trim()).toBe(
      "LEFT JOIN LATERAL ( SELECT formatted_text, raw_text FROM voice_transcriptions WHERE message_id = m.id ORDER BY version DESC LIMIT 1 ) vt ON m.type = 'voice'");
  });

  it('まとめて引く形は投稿ごとに 1 行 (DISTINCT ON)', () => {
    expect(latestTranscriptionsQuery('raw_text').replace(/\s+/g, ' ').trim()).toBe(
      'SELECT DISTINCT ON (message_id) message_id AS __message_id, raw_text FROM voice_transcriptions WHERE message_id = ANY($1::uuid[]) ORDER BY message_id, version DESC');
  });
});
