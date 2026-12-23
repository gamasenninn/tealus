/**
 * ★ 12-23 GPU を Whisper と分け合う (docs/18 §6.12、小野さん「A でいこう」)
 *
 * - 札は ~/.tealus/gpu-busy/<名前>.json (名前と置いた時刻)。名前ごとに 1 枚
 * - 3 時間を越えた札は外し忘れとみて無視する
 * - 札がある間、本番の /lh は断る (待たせない)・lh eval は次の問いの前で待つ
 * - 札を置く道具 scripts/gpu-busy.mjs が書く形を、LH が読める
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readGpuBusy, busyMessage, GpuBusyError, waitGpuFree, assertGpuFree, guardPort } from '../../src/lh/gpuBusy.mts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpubusy-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const put = (name: string, since: Date) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ name, since: since.toISOString() }));
const now = new Date('2026-12-23T10:20:00Z');   // JST 19:20

describe('readGpuBusy', () => {
  test('札が無ければ空 (フォルダが無くても)', () => {
    expect(readGpuBusy(dir, now)).toEqual([]);
    expect(readGpuBusy(path.join(dir, 'nope'), now)).toEqual([]);
  });

  test('★ 札があれば名前と時刻 (古い順)', () => {
    put('v2m', new Date('2026-12-23T10:05:00Z'));
    put('yt', new Date('2026-12-23T10:00:00Z'));
    expect(readGpuBusy(dir, now).map((m) => m.name)).toEqual(['yt', 'v2m']);
  });

  test('★ 3 時間を越えた札は無視し、一言残す', () => {
    put('v2m', new Date('2026-12-23T07:00:00Z'));
    const warns: string[] = [];
    expect(readGpuBusy(dir, now, (w) => warns.push(w))).toEqual([]);
    expect(warns.join()).toMatch(/v2m/);
  });

  test('壊れた札は無視する (形が違う・読めない)', () => {
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    fs.writeFileSync(path.join(dir, 'nodate.json'), JSON.stringify({ name: 'x' }));
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'x');
    expect(readGpuBusy(dir, now)).toEqual([]);
  });

  test('先の時刻の札も効く (時計のずれ)・名前はファイル名から', () => {
    fs.writeFileSync(path.join(dir, 'v2m.json'), JSON.stringify({ since: '2026-12-23T10:21:00Z' }));
    expect(readGpuBusy(dir, now).map((m) => m.name)).toEqual(['v2m']);
  });
});

describe('断る・待つ', () => {
  test('★ 断りの文は名前と日本時間の時刻を言う', () => {
    put('v2m', new Date('2026-12-23T10:05:00Z'));
    const msg = busyMessage(readGpuBusy(dir, now));
    expect(msg).toMatch(/v2m/);
    expect(msg).toMatch(/19:05/);
    expect(() => assertGpuFree(dir, now)).toThrow(GpuBusyError);
    try { assertGpuFree(dir, now); } catch (e) { expect((e as Error).message).toBe(msg); }
  });

  test('★ 見せる名前 (label) があれば断りの文はそちら', () => {
    fs.writeFileSync(path.join(dir, 'v2m.json'), JSON.stringify({ name: 'v2m', since: '2026-12-23T10:05:00Z', label: '議事録の文字起こし' }));
    expect(busyMessage(readGpuBusy(dir, now))).toContain('議事録の文字起こし (19:05 から)');
  });

  test('★ 監査 44: guardPort は呼ぶ直前ごとに札を見る (札が置かれた後は呼ばない)', async () => {
    let calls = 0;
    const port = { model: 'glimmer', chat: async (_m: unknown[]) => { calls++; return 'ok'; } };
    const g = guardPort(port, () => assertGpuFree(dir, now));
    expect(g.model).toBe('glimmer');
    await expect(g.chat([])).resolves.toBe('ok');
    put('v2m', new Date('2026-12-23T10:05:00Z'));
    await expect(g.chat([])).rejects.toBeInstanceOf(GpuBusyError);
    expect(calls).toBe(1);
  });

  test('札が無ければ通る', () => {
    expect(() => assertGpuFree(dir, now)).not.toThrow();
  });

  test('★ waitGpuFree は札が外れるまで待ち、待った秒数を返す', async () => {
    put('v2m', new Date('2026-12-23T10:05:00Z'));
    let t = now.getTime();
    let polls = 0;
    const logs: string[] = [];
    const waited = await waitGpuFree(dir, {
      now: () => new Date(t),
      sleep: async (ms) => { t += ms; polls++; if (polls === 3) fs.rmSync(path.join(dir, 'v2m.json')); },
      log: (l) => logs.push(l),
      pollMs: 30_000,
    });
    expect(waited).toBe(90);
    expect(logs.length).toBeGreaterThanOrEqual(1);   // 待ち始めに一言
  });

  test('札が無ければ待たない', async () => {
    const waited = await waitGpuFree(dir, { now: () => now, sleep: async () => { throw new Error('待たない'); }, log: () => {}, pollMs: 1 });
    expect(waited).toBe(0);
  });
});

describe('scripts/gpu-busy.mjs', () => {
  const script = path.join(import.meta.dirname, '..', '..', 'scripts', 'gpu-busy.mjs');
  const run = (...a: string[]) => execFileSync(process.execPath, [script, ...a], { env: { ...process.env, LH_GPU_BUSY_DIR: dir, LH_GPU_ROUTER_URL: 'http://127.0.0.1:1' }, encoding: 'utf8' });

  test('★ on で置いた札を LH が読め、off で外れる (router に届かなくても札は置く)', () => {
    run('on', 'v2m');
    const marks = readGpuBusy(dir, new Date());
    expect(marks.map((m) => m.name)).toEqual(['v2m']);
    run('off', 'v2m');
    expect(readGpuBusy(dir, new Date())).toEqual([]);
  });

  test('名前ごとに 1 枚 (片方を外してももう片方は残る)', () => {
    run('on', 'v2m'); run('on', 'yt');
    run('off', 'v2m');
    expect(readGpuBusy(dir, new Date()).map((m) => m.name)).toEqual(['yt']);
  });

  test('名前に使えない字は断る (フォルダの外に書かない)', () => {
    expect(() => run('on', '../x')).toThrow();
    expect(fs.existsSync(path.join(dir, '..', 'x.json'))).toBe(false);
  });
});
