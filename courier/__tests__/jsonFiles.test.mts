/**
 * 人が手で書く設定 (bridges.json・auth.json) は BOM 付きでも読む (リファクタリングループ 16、12-01)
 * ★ 配達役には本体の stripBom の写しが無く、Windows のメモ帳で保存した bridges.json で起動しなかった。
 *   auth.json は catch で「無い」と同じ扱いになり、HTTP の班を黙って配らなかった (理由が記録に出ない)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadBridges, loadAuth } from '../src/config.mts';
import { parseJsonText } from '../../shared/jsonText.mts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'courier-j-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const BOM = String.fromCharCode(0xfeff);

describe('parseJsonText', () => {
  it('先頭の BOM を外して読む・途中の U+FEFF は触らない', () => {
    expect(parseJsonText(`${BOM}{"a":1}`)).toEqual({ a: 1 });
    expect(parseJsonText(`{"a":"x${BOM}"}`)).toEqual({ a: `x${BOM}` });
  });
});

describe('bridges.json', () => {
  it('★ BOM 付きでも読める', () => {
    fs.writeFileSync(path.join(dir, 'bridges.json'), BOM + JSON.stringify([{ project: 'panedeck', adapter: 'herdr', agent: 'pd' }]));
    expect(loadBridges(dir)).toEqual({ ok: true, bridges: [{ project: 'panedeck', adapter: 'herdr', agent: 'pd', dryRun: true, queue: 'file' }], skipped: [] });
  });
});

describe('loadAuth', () => {
  const write = (text: string) => fs.writeFileSync(path.join(dir, 'auth.json'), text);
  const full = { api_url: 'http://localhost:3000', login_id: 'courier', password: 'x' };

  it('★ BOM 付きでも読める', () => {
    write(BOM + JSON.stringify(full));
    expect(loadAuth(dir)).toEqual({ auth: full });
  });

  it('無いのは正常 (理由なし)', () => {
    expect(loadAuth(dir)).toEqual({ auth: null });
  });

  it('★ 壊れている・欄が足りないときは理由を返す (「無い」と区別する)', () => {
    write('{壊');
    expect(loadAuth(dir).auth).toBeNull();
    expect(loadAuth(dir).problem).toMatch(/JSON/);
    write(JSON.stringify({ api_url: 'http://x' }));
    expect(loadAuth(dir)).toEqual({ auth: null, problem: expect.stringMatching(/login_id/) });
  });
});
