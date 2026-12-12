/**
 * device:active — 人ごと・部屋ごとに「最後に触った端末」を 1 つ覚え、その人の全端末へ配る
 * (2026-12-10 小野さん判断 B。2026-12-12 改善ループのフォーム 4 番 A で部屋ごとに。docs/07 §3.4)
 * 読み上げは、その部屋の目印が自分か、まだ誰も決まっていない (無い) 端末だけが鳴らす (決めるのは画面の側)
 * ★ 部屋ごとにする前は人ごとに 1 つで、スマホで部屋 Y を開いたまま PC で部屋 X を触ると、Y の読み上げがどこでも鳴らなかった
 */
import type { AddressInfo } from 'node:net';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';
import { setupTestDb, cleanTestDb, closeTestDb } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { server as appServer } from '../../src/app.mts';
import { getActiveDevice, clearActiveDevices } from '../../src/socket/activeDevice.mts';

type Got = { device_id?: string | null; room_id?: string; rooms?: Record<string, string> };
interface Conn { socket: ClientSocket; got: Got[] }

const ROOM_X = '11111111-1111-4111-8111-111111111111';
const ROOM_Y = '22222222-2222-4222-8222-222222222222';

describe('Socket.IO device:active (読み上げは部屋ごとに最後に触った端末だけ)', () => {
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
    socket.on('device:active', (d: Got) => conn.got.push(d));
    socket.on('connect', () => resolve(conn));
    socket.on('connect_error', reject);
    socket.connect();
    conns.push(conn);
  });
  const settle = () => new Promise((r) => setTimeout(r, 150));

  it('つないだとき、いま覚えている部屋ごとの目印 (まだ無ければ空) が届く。device_id は null (古い画面は今までどおり全部鳴る)', async () => {
    const a = await connect(token);
    await settle();
    expect(a.got).toEqual([{ device_id: null, rooms: {} }]);
  });

  it('★ 1 台が部屋 X で知らせると、同じ人の全端末に部屋つきで届き、本体が部屋ごとに覚える', async () => {
    const a = await connect(token);
    const b = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-phone-1', room_id: ROOM_X });
    await settle();
    expect(a.got.at(-1)).toEqual({ device_id: 'dev-phone-1', room_id: ROOM_X });
    expect(b.got.at(-1)).toEqual({ device_id: 'dev-phone-1', room_id: ROOM_X });
    expect(getActiveDevice(userId, ROOM_X)).toBe('dev-phone-1');
    expect(getActiveDevice(userId, ROOM_Y)).toBeNull();
  });

  it('★★ 部屋 Y はスマホ・部屋 X は PC、と別々に覚える (PC で X を触っても Y はスマホのまま)', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-phone', room_id: ROOM_Y });
    a.socket.emit('device:active', { device_id: 'dev-pc', room_id: ROOM_X });
    await settle();
    expect(getActiveDevice(userId, ROOM_Y)).toBe('dev-phone');
    expect(getActiveDevice(userId, ROOM_X)).toBe('dev-pc');
  });

  it('★ その部屋を離れた端末は手放す (目印がその端末のときだけ。ほかの端末の目印は消さない)', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-pc', room_id: ROOM_Y });
    await settle();
    a.socket.emit('device:release', { device_id: 'dev-phone', room_id: ROOM_Y });   // 自分ではない → 消さない
    await settle();
    expect(getActiveDevice(userId, ROOM_Y)).toBe('dev-pc');
    a.socket.emit('device:release', { device_id: 'dev-pc', room_id: ROOM_Y });
    await settle();
    expect(getActiveDevice(userId, ROOM_Y)).toBeNull();
    expect(a.got.at(-1)).toEqual({ device_id: null, room_id: ROOM_Y });
  });

  it('★ あとからつないだ端末には、いま覚えている部屋ごとの目印が届く', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-pc-1', room_id: ROOM_X });
    await settle();
    const c = await connect(token);
    await settle();
    expect(c.got).toEqual([{ device_id: null, rooms: { [ROOM_X]: 'dev-pc-1' } }]);
  });

  it('★ 端末が切れても目印は残す (フォーム 5 番 A: ほかの端末は触るまで鳴らない)', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-pc', room_id: ROOM_X });
    await settle();
    a.socket.close();
    await settle();
    expect(getActiveDevice(userId, ROOM_X)).toBe('dev-pc');
  });

  it('★★ 別の人の端末には届かない', async () => {
    const a = await connect(token);
    const other = await connect(otherToken);
    await settle();
    a.socket.emit('device:active', { device_id: 'dev-a', room_id: ROOM_X });
    await settle();
    expect(other.got).toEqual([{ device_id: null, rooms: {} }]);
  });

  it('形が違うものは無視する (端末の目印の形・部屋の ID の形・部屋の無い古い画面の知らせ)', async () => {
    const a = await connect(token);
    await settle();
    a.socket.emit('device:active', null);
    a.socket.emit('device:active', { device_id: 123, room_id: ROOM_X });
    a.socket.emit('device:active', { device_id: 'x'.repeat(65), room_id: ROOM_X });
    a.socket.emit('device:active', { device_id: 'a b<c>', room_id: ROOM_X });
    a.socket.emit('device:active', { device_id: 'dev-ok', room_id: 'not-a-room' });
    a.socket.emit('device:active', { device_id: 'dev-old' });
    a.socket.emit('device:release', { device_id: 'dev-ok' });
    await settle();
    expect(a.got).toEqual([{ device_id: null, rooms: {} }]);
    expect(getActiveDevice(userId, ROOM_X)).toBeNull();
  });
});
