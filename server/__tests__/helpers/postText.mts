/**
 * テストの下ごしらえ: 部屋に文の投稿を 1 つ置く (2026-12-04 見直し B-7)
 *
 * ★ REST の新規投稿 (POST /api/rooms/:id/messages) は 12-04 からスタンプだけになった。それまでテストは
 *   この口で文を置いていた。その口が文にしていたのは INSERT だけ (配信・通知・AI 通知・プレビューは無し、
 *   docs/07 の旧 #9) なので、同じ INSERT をここで行う。下ごしらえの結果は前と同じになる。
 * ★ 確かめないこと: 部屋のメンバーか・返信先や転送元を指してよいか・長さ。それらを確かめるテストは
 *   本物の口 (socket の message:send、/api/bot/push、スタンプの REST) を使うこと
 *
 * 書き方は supertest と同じ形にしてある (置き換えやすいように):
 *   await postText(roomId).set('Authorization', `Bearer ${token}`).send({ content: 'x' })
 *   → { status: 201, body: { message } }
 */
import jwt from 'jsonwebtoken';
import { getTestPool } from './db.mts';

interface PostTextBody {
  content: string;
  reply_to?: string | null;
  forwarded_from?: string | null;
}

function userIdFrom(authValue: string | undefined): string {
  const token = String(authValue ?? '').replace(/^Bearer\s+/i, '');
  const decoded = jwt.decode(token) as { id?: string } | null;
  if (!decoded?.id) throw new Error('postText: Authorization の鍵から利用者が読めません');
  return decoded.id;
}

export function postText(roomId: string) {
  let authValue: string | undefined;
  const chain = {
    set(nameOrHeaders: string | Record<string, string>, value?: string) {
      authValue = typeof nameOrHeaders === 'string' ? value : nameOrHeaders.Authorization;
      return chain;
    },
    async send(body: PostTextBody) {
      // ★ 時刻は部屋の最後の投稿より必ず後にする。REST を通していた頃は 1 回ごとに往復があり、時刻が自然にずれていた。
      //   続けて INSERT すると同じ時刻になることがあり、(時刻, id) で並べるテスト (messages.test の #511・#664) が CI で時々落ちた (12-04)
      const { rows: [message] } = await getTestPool().query(
        `INSERT INTO messages (room_id, sender_id, content, type, reply_to, forwarded_from, created_at)
         VALUES ($1, $2, $3, 'text', $4, $5,
                 GREATEST(clock_timestamp(), (SELECT max(created_at) + interval '1 millisecond' FROM messages WHERE room_id = $1)))
         RETURNING *`,
        [roomId, userIdFrom(authValue), body.content.trim(), body.reply_to || null, body.forwarded_from || null],
      );
      return { status: 201, body: { message } };
    },
  };
  return chain;
}
