/**
 * device:active — 人ごとに「最後に触った端末」を 1 つ覚え、その人の全端末へ配る (2026-12-10、小野さん判断 B。docs/07 §3.4)
 * 読み上げは、目印が自分か、まだ誰も決まっていない (null) 端末だけが鳴らす (決めるのは画面の側)
 */
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import { setupTestDb, cleanTestDb, closeTestDb } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { server as appServer } from '../../src/app.mts';
import { getActiveDevice, clearActiveDevices } from '../../src/socket/activeDevice.mts';

interface Conn { socket: ClientSocket; got: (string | null)[] }

describe('Socket.IO device:active (読み上げは最後に触った端末だけ)', () => {
  let port: number;
  let conns: Conn[] = [];
  let userId: string, token: string, otherToken: string;

  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => {
      appServer.listen(0, () => { port = (appServer.address() as AddressInfo).port; resolve(); });
    });
  });
  afterAll(async () => { appServer.close(); await closeTestDb(); });

  beforeEach(async () => {
    await cleanTestDb();
    clearActiveDevices();
    const u = await createTestUser({ login_id: 'EMP001', display_name: '田中太郎', password: 'pass123' });
    userId = u.user.id; token = u.token;
    const o = await createTestUser({ login_id: 'EMP002', display_name: '鈴木花子', password: 'pass123' });
    otherToken = o.token;
  });
  afterEach(() => { for (const c of conns) c.socket.close(); conns = []; });

  /** つなぐ前に受け口を付ける (つないだ直後の 1 通を取りこぼさない) */
  const connect = (t: string) => new Promise<Conn>((resolve, reject) => {
    const socket = Client(`http://localhost:${port}`, { auth: { token: t }, transports: ['websocket'], autoConnect: false });
    const conn: Conn = { socket, got: [] };
    socket.on('device:active', (d: { device_id: string | null }) => conn.got.push(d.device_id));
    socket.on('connect', () => resolve(conn));
    socket.on('connect_error', reject);
    socket.connect();
    conns.push(conn);
  });
  const settle = () => new Promise((r) => setTimeout(r, 150));

  it('つないだとき、まだ誰も決まっていなければ null が届く', async () => {
    const a = await connect(token);
    await settle();
    expect(a.got).toEqual([null]);
  });

  it('★ 1 台が知らせると、同じ人の全端末に届き、本体が覚える', async () => {
    const a = await connect(token);
    const b = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-phone-1' });
    await settle();
    expect(a.got.at(-1)).toBe('dev-phone-1');
    expect(b.got.at(-1)).toBe('dev-phone-1');
    expect(getActiveDevice(userId)).toBe('dev-phone-1');
  });

  it('★ あとからつないだ端末には、いま覚えている目印が届く', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-pc-1' });
    await settle();
    const c = await connect(token);
    await settle();
    expect(c.got).toEqual(['dev-pc-1']);
  });

  it('★★ 別の人の端末には届かない', async () => {
    const a = await connect(token);
    const other = await connect(otherToken);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-a' });
    await settle();
    expect(other.got).toEqual([null]);
  });

  it('形が違うものは無視する (文字列でない・長すぎる・使えない文字)', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', null);
    a.socket.emit('device:active', { device_id: 123 });
    a.socket.emit('device:active', { device_id: 'x'.repeat(65) });
    a.socket.emit('device:active', { device_id: 'a b<c>' });
    a.socket.emit('device:active', { device_id: '' });
    await settle();
    expect(a.got).toEqual([null]);
    expect(getActiveDevice(userId)).toBeNull();
  });
});
