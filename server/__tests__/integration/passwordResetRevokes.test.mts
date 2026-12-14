/**
 * 12-13 フォーム 9 (小野さん判断 A): 管理者がパスワードを入れ直したら、それより前にログインした端末は入り直し
 *
 * ★ 以前は鍵が期限 (最長 30 日) まで使え、入れ直しても古い端末は使い続けられた
 * ★ 入れ直した時刻 (users.password_changed_at) より前のログインの鍵を、REST と socket の両方で断る
 */
import type { AddressInfo } from 'node:net';
import { io as Client } from 'socket.io-client';
import request from 'supertest';
import { app, server as appServer } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';

describe('パスワードの入れ直しで古い鍵を断る', () => {
  let port: number;
  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => { appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; resolve(); }); });
  });
  afterAll(async () => { appServer.close(); await closeTestDb(); });
  beforeEach(async () => { await cleanTestDb(); });

  const admin = async () => {
    const a = await createTestUser({ login_id: 'ADM001', display_name: '管理者' });
    await getTestPool().query(`UPDATE users SET role = 'admin' WHERE id = $1`, [a.user.id]);
    return a;
  };

  it('★ 管理者が入れ直すと時刻が残る (自分のを入れ直したときは残さない = 今の端末を落とさない)', async () => {
    const a = await admin();
    const u = await createTestUser({ login_id: 'EMP501', display_name: '本人' });
    const res = await request(app).put(`/api/admin/users/${u.user.id}`).set('Authorization', `Bearer ${a.token}`).send({ password: 'newpassword123' });
    expect(res.status).toBe(200);
    const row = await getTestPool().query(`SELECT password_changed_at FROM users WHERE id = $1`, [u.user.id]);
    expect(row.rows[0].password_changed_at).not.toBeNull();

    const self = await request(app).put(`/api/admin/users/${a.user.id}`).set('Authorization', `Bearer ${a.token}`).send({ password: 'newpassword456' });
    expect(self.status).toBe(200);
    const me = await getTestPool().query(`SELECT password_changed_at FROM users WHERE id = $1`, [a.user.id]);
    expect(me.rows[0].password_changed_at).toBeNull();
  });

  it('★★ 入れ直す前のログインの鍵は、REST も socket も断る', async () => {
    const u = await createTestUser({ login_id: 'EMP502', display_name: '本人' });
    expect((await request(app).get('/api/rooms').set('Authorization', `Bearer ${u.token}`)).status).toBe(200);
    // 鍵より後に入れ直した、とする (同じ秒は通すので、少し先の時刻にする)
    await getTestPool().query(`UPDATE users SET password_changed_at = now() + interval '5 seconds' WHERE id = $1`, [u.user.id]);
    expect((await request(app).get('/api/rooms').set('Authorization', `Bearer ${u.token}`)).status).toBe(401);

    const err = await new Promise<string>((resolve) => {
      const s = Client(`http://localhost:${port}`, { auth: { token: u.token }, transports: ['websocket'], reconnection: false });
      s.on('connect', () => { s.close(); resolve('connected'); });
      s.on('connect_error', (e) => { s.close(); resolve(e.message); });
    });
    expect(err).toBe('トークンが無効です');
  });
});
