/**
 * 手で書く設定ファイルの読み方 (リファクタリングループ 2、11-30)。
 * ★ 先頭の BOM はどの設定でも外す (トリガーの設定は BOM 付きで全部止まっていた)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripBom, parseJsonText, readJsonFile, isNonEmptyString } from '../../src/utils/jsonConfig.mts';
import { loadTriggers } from '../../src/services/roomTriggers.mts';
import { loadWatchdogs } from '../../src/services/watchdogs.mts';
import { loadGroupToRoomMap } from '../../src/services/lineGroupMappings.mts';

const BOM = '﻿';
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsoncfg-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const write = (name: string, text: string) => { const p = path.join(dir, name); fs.writeFileSync(p, text, 'utf8'); return p; };

describe('jsonConfig', () => {
  test('stripBom は先頭の BOM だけを外す', () => {
    expect(stripBom(`${BOM}{}`)).toBe('{}');
    expect(stripBom('{}')).toBe('{}');
    expect(stripBom(`{"a":"${BOM}"}`)).toBe(`{"a":"${BOM}"}`);
  });

  test('parseJsonText は BOM 付きでも読む・壊れていれば投げる', () => {
    expect(parseJsonText(`${BOM}[1]`)).toEqual([1]);
    expect(() => parseJsonText('{')).toThrow();
  });

  test('readJsonFile: 無い / 読める / 壊れている', () => {
    expect(readJsonFile(path.join(dir, 'none.json'))).toEqual({ kind: 'missing' });
    const ok = readJsonFile(write('ok.json', `${BOM}{"a":1}`));
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') { expect(ok.value).toEqual({ a: 1 }); expect(typeof ok.mtime?.getTime()).toBe("number"); }
    expect(readJsonFile(write('bad.json', '{')).kind).toBe('bad');
  });

  test('isNonEmptyString', () => {
    expect(isNonEmptyString('a')).toBe(true);
    expect(isNonEmptyString('  ')).toBe(false);
    expect(isNonEmptyString(1)).toBe(false);
  });
});

describe('各設定が BOM 付きのファイルを読める', () => {
  test('トリガー (以前は「JSON として読めません」で全部止まった)', () => {
    const p = write('room-triggers.json', `${BOM}[]`);
    const r = loadTriggers(p);
    expect(r.warnings).toEqual([]);
    expect(typeof r.mtime?.getTime()).toBe("number");
  });

  test('トリガー: 無いのは正常 (警告なし)・壊れていれば警告', () => {
    expect(loadTriggers(path.join(dir, 'none.json'))).toEqual({ triggers: [], warnings: [], mtime: null });
    const bad = loadTriggers(write('t.json', '{'));
    expect(bad.triggers).toEqual([]);
    expect(bad.warnings[0]).toMatch(/JSON として読めません/);
  });

  test('検証が投げても起動を止めない (警告にする)', () => {
    const t = loadTriggers(write('t2.json', '[{"id":"a","room_id":"r","message":"m","as_user_id":"u","when":"immediate","types":[{"toString":1}]}]'));
    expect(t.triggers).toEqual([]);
    expect(t.warnings.length).toBe(1);
    const w = loadWatchdogs(write('w2.json', '{"notify":{"room_id":"00000000-0000-4000-8000-000000000001","as_user_id":"00000000-0000-4000-8000-000000000002"},"watches":[{"id":"x","kind":{"toString":1}}]}'));
    expect(w.warnings.length).toBe(1);
  });

  test('見張り (前から外していた)', () => {
    const r = loadWatchdogs(write('watchdogs.json', `${BOM}{}`));
    expect(r.warnings[0]).not.toMatch(/JSON として読めません/);
    expect(loadWatchdogs(path.join(dir, 'none.json'))).toEqual({ config: null, warnings: [] });
  });

  test('LINE の対応表', () => {
    const p = write('map.json', `${BOM}{"g1":"r1"}`);
    expect(loadGroupToRoomMap({ filePath: p, envValue: '' })).toEqual({ g1: 'r1' });
  });
});
