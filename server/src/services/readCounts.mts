import { pool } from '../db/pool.mts';
import { isUuid } from '../utils/uuid.mts';
import { getIo } from '../io-registry.mts';

/**
 * 既読を付けた投稿の「既読 N」を数える (部屋に流す message:read の read_counts)。
 * ★ socket の message:read と REST の既読 (ホームで読んだお知らせ) が同じ数え方で配るよう、ここに 1 つだけ置く
 *   (以前は socket の道にしか無く、ホームで読まれても投稿者の開いている画面の「既読 N」が動かなかった、改善ループ 26 回目)
 */
export async function countReads(roomId: string, messageIds: unknown[]): Promise<Record<string, number>> {
  const readCounts = await pool.query<{ message_id: string; read_count: number }>(
    `SELECT m.id AS message_id,
            (SELECT COUNT(*)::int FROM room_read_cursors rrc
             WHERE rrc.room_id = $2 AND rrc.last_read_at >= m.created_at AND rrc.user_id != m.sender_id
            ) AS read_count
     FROM messages m
     WHERE m.id = ANY($1::uuid[]) AND m.room_id = $2`,
    // ★ #483 部屋に流す既読数も、この部屋のメッセージだけ (以前は別の部屋の ID も数えて流していた)
    [messageIds.filter(isUuid), roomId]
  );
  const counts: Record<string, number> = {};
  readCounts.rows.forEach(r => { counts[r.message_id] = r.read_count; });
  return counts;
}

/** pool でもトランザクションの client でも渡せる */
interface Queryable { query: (sql: string, params?: unknown[]) => Promise<unknown> }

/**
 * 既読の位置を進める (改善ループ 69、#649 B-3)。画面の既読・すべて既読・Bot の既読・socket の既読の 4 か所で使う。
 * ★ 新しいほうを残す (別の端末がより先まで読んでいたら戻さない)。以前は同じ 10 行を 4 か所に写していて、
 *   #553 で「すべて既読」の 1 か所だけこの守り (GREATEST) が無く、未読が戻りえた
 * ★ 位置は便の時刻 + 1 ミリ秒 (同じ時刻の便を未読に数えないため。前からの約束)
 */
export async function advanceReadCursor(db: Queryable, roomId: string, userId: string, messageId: string, createdAt: string | Date): Promise<void> {
  await db.query(
    `INSERT INTO room_read_cursors (room_id, user_id, last_read_message_id, last_read_at)
     VALUES ($1, $2, $3, $4::timestamptz + interval '1 millisecond')
     ON CONFLICT (room_id, user_id)
     DO UPDATE SET
       last_read_message_id = CASE
         WHEN room_read_cursors.last_read_at < EXCLUDED.last_read_at
         THEN EXCLUDED.last_read_message_id
         ELSE room_read_cursors.last_read_message_id
       END,
       last_read_at = GREATEST(room_read_cursors.last_read_at, EXCLUDED.last_read_at)`,
    [roomId, userId, messageId, createdAt],
  );
}

/**
 * 既読の位置を進め、位置が動いて「既読 N」が変わった投稿の ID を返す (改善ループ 142、承認 6)。
 * ★ 既読は人ごと・部屋ごとの位置 1 つなので、位置が 古い → 新しい に動いたとき数が変わるのは
 *   古い < 時刻 <= 新しい にある自分以外の投稿だけ。以前は画面が読み込んだ全部の ID を数えて配り、
 *   新着が 1 件来るたびに数の変わらない投稿まで部屋じゅうへ流していた
 * ★ 位置が動かなければ空 (配らない)。前の位置が無ければ下限なし。新しい 50 件まで (「すべて既読」と同じ)
 * ★ publishedOnly (お知らせをメンバーでない人が読んだ) なら公開された投稿だけ
 * ★ 位置は文字のまま受け渡す (JS の Date にするとマイクロ秒が落ち、境目の便が外れる)
 * ★ moved = 位置そのものが動いたか (12-06)。未読の知らせを出すかどうかに使う。changed が空でも動くことがある
 *   (間にあるのが自分の投稿・消した投稿だけ)。そのときは知らせる側に倒す
 */
export async function advanceReadCursorAndListChanged(
  roomId: string, userId: string, messageId: string, createdAt: string | Date, publishedOnly = false,
): Promise<{ changed: string[]; moved: boolean }> {
  const before = await pool.query<{ at: string }>(
    'SELECT last_read_at::text AS at FROM room_read_cursors WHERE room_id = $1 AND user_id = $2',
    [roomId, userId],
  );
  const old = before.rows[0]?.at ?? null;
  await advanceReadCursor(pool, roomId, userId, messageId, createdAt);
  const changed = await pool.query<{ id: string }>(
    `SELECT m.id FROM messages m
       JOIN room_read_cursors rrc ON rrc.room_id = m.room_id AND rrc.user_id = $2
      WHERE m.room_id = $1 AND m.sender_id != $2 AND m.is_deleted = false
        AND m.created_at <= rrc.last_read_at
        AND ($3::timestamptz IS NULL OR m.created_at > $3::timestamptz)
        AND ($4::boolean = false OR m.is_published = true)
      ORDER BY m.created_at DESC LIMIT 50`,
    [roomId, userId, old, publishedOnly],
  );
  const after = await pool.query<{ at: string }>(
    'SELECT last_read_at::text AS at FROM room_read_cursors WHERE room_id = $1 AND user_id = $2',
    [roomId, userId],
  );
  return { changed: changed.rows.map((r) => r.id), moved: (after.rows[0]?.at ?? null) !== old };
}

export interface ReadCountsPayload { room_id: string; read_counts: Record<string, number> }

/** 「既読 N」を部屋全員に配る (構造改善 6-6 の 2 歩目、2026-12-03。以前は routes の 3 か所が自分で配っていた) */
export function emitReadCounts(payload: ReadCountsPayload): void {
  getIo().to(payload.room_id).emit('message:read', payload);
}

/**
 * 既読の位置を進め、動いた範囲の「既読 N」を配る (人の既読 REST・socket・AI の口の 3 か所の共通部分)。
 * ★ リファクタリングループ 12 (11-30): 3 か所に写しがあり、改善ループ 142 で REST を直したあと AI の口を 143 で直し直した。
 *   配る先の既定は部屋全員 (REST と AI の口)。socket の口は自分を除くので emit を渡す。動かなければ配らない
 * ★ 返すのは「既読の位置が動いたか」(12-06、Q0 の 3 番)。呼ぶ側は、動いたときだけ自分の端末へ未読の知らせ (unread:changed) を出す。
 *   同じ所をもう一度読むたびに、自分の全部の窓が部屋の一覧を取り直していた (取り直しの約 2 割)
 */
export async function markReadAndBroadcast(
  roomId: string, userId: string, messageId: string, createdAt: string | Date,
  opts: { publishedOnly?: boolean; emit?: (payload: ReadCountsPayload) => void } = {},
): Promise<boolean> {
  const { changed, moved } = await advanceReadCursorAndListChanged(roomId, userId, messageId, createdAt, opts.publishedOnly ?? false);
  if (changed.length > 0) (opts.emit ?? emitReadCounts)({ room_id: roomId, read_counts: await countReads(roomId, changed) });
  return moved;
}
