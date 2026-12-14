/**
 * お知らせの部屋で「公開」を切り替えたら、部屋のメンバーでない人の画面にも知らせる (12-13 フォーム 4)
 *
 * ★ ホームのお知らせは部屋のメンバーかどうかに関係なく全員 (ゲストを除く) に出る (rooms.mts /announcements)。
 *   公開の切り替えは部屋の中にしか配っていなかったので、メンバーでない人のホームは開き直すまで古かった。
 * ★ 届けるのは「どの投稿が公開/非公開になったか」だけ (本文は載せない)。音・通知は出さない (小野さん判断 A)。
 *   公開を切り替えられるのはお知らせの部屋だけ (それ以外は 400)
 */
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { app, server as appServer } from '../../src/app.mts';

describe('お知らせの公開を、メンバーでない人にも知らせる', () => {
  let port: number;
  const clients: ClientSocket[] = [];
  let author: { id: string; token: string };
  let outsider: { id: string; token: string };
  let roomId: string;
  let msgId: string;

  const connect = (token: string) => new Promise<ClientSocket>((resolve, reject) => {
    const c = Client(`http://localhost:${port}`, { auth: { token }, transports: ['websocket'] });
    c.on('connect', () => { clients.push(c); setTimeout(() => resolve(c), 200); });
    c.on('connect_error', reject);
  });
  const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
  const until = async (ok: () => boolean, ms = 3000) => {
    for (const t0 = Date.now(); !ok() && Date.now() - t0 < ms;) await settle(25);
    await settle(100);
  };

  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => { appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; resolve(); }); });
  });
  afterAll(async () => { appServer.close(); await closeTestDb(); });
  beforeEach(async () => {
    await cleanTestDb();
    const a = await createTestUser({ login_id: 'EMP401', display_name: '書く人' });
    const b = await createTestUser({ login_id: 'EMP402', display_name: '部屋の外の人' });
    author = { id: a.user.id, token: a.token };
    outsider = { id: b.user.id, token: b.token };
    roomId = (await request(app).post('/api/rooms').set('Authorization', `Bearer ${author.token}`)
      .send({ name: 'お知らせ', member_ids: [] })).body.room.id;
    const { rows } = await getTestPool().query<{ id: string }>(
      `INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, '全体へ', 'text') RETURNING id`, [roomId, author.id]);
    msgId = rows[0].id;
    await getTestPool().query('UPDATE rooms SET is_announcement = true WHERE id = $1', [roomId]);
  });
  afterEach(() => { while (clients.length) clients.pop()!.close(); });

  const publish = () => request(app).patch(`/api/rooms/${roomId}/messages/${msgId}/publish`)
    .set('Authorization', `Bearer ${author.token}`).send({ is_published: true });

  it('★ お知らせの部屋なら、メンバーでない人にも届く (本文は載せない)', async () => {
    const s = await connect(outsider.token);
    const got: unknown[] = [];
    s.on('message:published', (d: unknown) => got.push(d));
    expect((await publish()).status).toBe(200);
    await until(() => got.length > 0);
    expect(got).toEqual([{ message_id: msgId, is_published: true }]);
  });
});
