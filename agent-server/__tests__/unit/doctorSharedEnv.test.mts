/**
 * 構造の見直し 16 (12-14): 同じ値を agent-server/.env と server/.env の両方から読んでいる → 食い違いを doctor で見つける
 * ★ 値は出さない (doctor の約束 4)。一致・食い違い・片方だけ、の 3 つだけを言う
 */
import { judgeSharedEnv } from '../../src/lib/doctorSharedEnv.mts';

const S = 'secret-value-aaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('judgeSharedEnv', () => {
  it('揃っていれば info 1 件', () => {
    const out = judgeSharedEnv({ JWT_SECRET: S }, { JWT_SECRET: S });
    expect(out).toHaveLength(1);
    expect(out[0].level).toBe('info');
  });

  it('★ JWT_SECRET が違えば warn (値は出さない)', () => {
    const out = judgeSharedEnv({ JWT_SECRET: S }, { JWT_SECRET: S + 'x' });
    const w = out.find((f) => f.level === 'warn')!;
    expect(w.detail).toMatch(/JWT_SECRET/);
    expect(JSON.stringify(out)).not.toContain(S);
  });

  it('★ JWT_SECRET が片方だけなら warn', () => {
    expect(judgeSharedEnv({}, { JWT_SECRET: S }).some((f) => f.level === 'warn' && /JWT_SECRET/.test(f.detail))).toBe(true);
  });

  it('LOCAL_TTL_PATH は両方とも未設定なら揃っている (どちらも既定)', () => {
    expect(judgeSharedEnv({ JWT_SECRET: S }, { JWT_SECRET: S }).every((f) => f.level === 'info')).toBe(true);
  });

  it('★ LOCAL_TTL_PATH が片方だけ・違う値なら warn', () => {
    expect(judgeSharedEnv({ JWT_SECRET: S, LOCAL_TTL_PATH: 'a.ttl' }, { JWT_SECRET: S }).some((f) => /LOCAL_TTL_PATH/.test(f.detail) && f.level === 'warn')).toBe(true);
    expect(judgeSharedEnv({ JWT_SECRET: S, LOCAL_TTL_PATH: 'a' }, { JWT_SECRET: S, LOCAL_TTL_PATH: 'b' }).some((f) => f.level === 'warn')).toBe(true);
  });

  it('★ CC_QUEUE_DIR が agent-server/.env にだけあり本体と違えば warn (本体は server/.env しか読まない)', () => {
    const out = judgeSharedEnv({ JWT_SECRET: S, CC_QUEUE_DIR: 'C:/q' }, { JWT_SECRET: S });
    const w = out.find((f) => /CC_QUEUE_DIR/.test(f.detail))!;
    expect(w.level).toBe('warn');
    expect(w.fix).toMatch(/server\/\.env/);
  });

  it('server/.env が読めない (null) なら突き合わせられないと info で言う', () => {
    const out = judgeSharedEnv({ JWT_SECRET: S }, null);
    expect(out).toHaveLength(1);
    expect(out[0].detail).toMatch(/server\/\.env/);
  });
});
