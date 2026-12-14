/**
 * 構造の見直し 19 (12-14): 部屋の AI 設定はファイル、部屋は DB → 消した部屋の設定が残る。まず doctor で数える
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listRoomConfigRoomIds, judgeOrphanRoomConfigs } from '../../src/lib/doctorRoomConfigs.mts';
import { systemDbEnv } from '../../src/lib/doctorDeep.mts';

describe('listRoomConfigRoomIds', () => {
  it('_room-configs/<agentId>/<roomId> の roomId を集める (無ければ空)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drc-'));
    expect(listRoomConfigRoomIds(root)).toEqual([]);
    fs.mkdirSync(path.join(root, '_room-configs', 'a1', 'r1'), { recursive: true });
    fs.mkdirSync(path.join(root, '_room-configs', 'a1', 'r2'), { recursive: true });
    fs.mkdirSync(path.join(root, '_room-configs', 'a2', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(root, '_room-configs', 'a1', 'stray.txt'), '');
    expect(listRoomConfigRoomIds(root).sort()).toEqual(['r1', 'r1', 'r2']);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('judgeOrphanRoomConfigs', () => {
  it('全部ある部屋なら info', () => {
    expect(judgeOrphanRoomConfigs(['r1', 'r2'], new Set(['r1', 'r2', 'r3'])).level).toBe('info');
  });

  it('★ 消した部屋の設定があれば数を warn で (部屋の id は出す・中身は読まない)', () => {
    const f = judgeOrphanRoomConfigs(['r1', 'gone1', 'gone2'], new Set(['r1']));
    expect(f.level).toBe('warn');
    expect(f.detail).toMatch(/2 /);
  });

  it('DB を引けなければ数えたことにしない (info で「確かめていない」)', () => {
    const f = judgeOrphanRoomConfigs(['r1'], null);
    expect(f.level).toBe('info');
    expect(f.detail).toMatch(/確かめていません/);
  });

  it('★ DB から部屋が 1 つも見えないなら、消したとは言わない (RLS で見えていないだけのことがある)', () => {
    const f = judgeOrphanRoomConfigs(['r1'], new Set());
    expect(f.level).toBe('info');
    expect(f.detail).toMatch(/確かめていません/);
  });
});

describe('systemDbEnv (12-14 小野さん判断: 部屋を数えるときだけ人のいない仕事の口座)', () => {
  it('server/.env に DB_SYSTEM_USER があれば口座だけ差し替える (DB の場所はそのまま)', () => {
    const got = systemDbEnv({ DB_HOST: 'h', DB_USER: 'app', DB_PASSWORD: 'p1' }, { DB_SYSTEM_USER: 'sys', DB_SYSTEM_PASSWORD: 'p2' });
    expect(got).toEqual({ DB_HOST: 'h', DB_USER: 'sys', DB_PASSWORD: 'p2' });
  });
  it('無ければ agent-server の設定のまま', () => {
    const env = { DB_USER: 'app' };
    expect(systemDbEnv(env, {})).toBe(env);
  });
});
