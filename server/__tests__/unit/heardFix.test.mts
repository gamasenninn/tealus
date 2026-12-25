/**
 * 聞き違いを機械で直す (docs/15 §3.5、2026-12-26 班の議論 3 回目・利用者が「本番に出してよい」)。
 * organon.ttl → 「聞き違い → 行き先」の表 (buildHeardFixTable) と、整えた後の文への当て方 (applyHeardFixes)。
 * ★ 語はすべて作りもの (会社の言葉はこの repo に入れない、決まり ⑥)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildHeardFixTable } from '../../scripts/organonDictProjection.mts';
import { applyHeardFixes, heardFixFor, fixFormattedText, __resetHeardFixCacheForTest } from '../../src/services/heardFix.mts';

const PREFIX = `
@prefix org1: <https://tealus.local/organon/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
`;

const TTL = PREFIX + `
org1:アオヤマ a org1:Role ;
    rdfs:label "青山" ;
    org1:alias "アオヤマ", "アオヤマさん", "マオヤマ" ;
    skos:hiddenLabel "マオヤマ" ;
    skos:altLabel "アオヤマ" ;
    org1:replaceTo "青山" ;
    org1:status "confirmed" .

org1:ナンジョウ a org1:Role ;
    rdfs:label "南条一郎" ;
    org1:alias "イチさん", "ピチさん", "ナンジョウ" ;
    skos:hiddenLabel "ピチさん", "ニンジョウ" ;
    skos:altLabel "イチさん" ;
    org1:replaceTo "南条" ;
    org1:replacement [ org1:heard "ピチさん" ; org1:to "イチさん" ] ;
    org1:status "confirmed" .

org1:候補 a org1:Role ;
    rdfs:label "候補の人" ;
    skos:hiddenLabel "コウボ" ;
    org1:replaceTo "候補の人" ;
    org1:status "candidate" .

org1:行き先なし a org1:Role ;
    rdfs:label "行き先なしの人" ;
    skos:hiddenLabel "ユキサキ" ;
    org1:status "confirmed" .

org1:外れた行き先 a org1:Role ;
    rdfs:label "外れの人" ;
    skos:hiddenLabel "ハズレ" ;
    org1:replacement [ org1:heard "ハズレ" ; org1:to "どこにもない語" ] ;
    org1:status "confirmed" .
`;

describe('buildHeardFixTable (organon.ttl → 聞き違い → 行き先)', () => {
  const table = buildHeardFixTable(TTL);
  const pairs = Object.fromEntries(table.rules.map((r) => [r.heard, r.to]));

  test('聞き違いだけが表に入る (言い換えや別名は入らない)', () => {
    expect(pairs['マオヤマ']).toBe('青山');
    expect(pairs['アオヤマ']).toBeUndefined();
    expect(pairs['イチさん']).toBeUndefined();
  });

  test('聞き違いごとの行き先 (org1:replacement) が、項目の replaceTo より先', () => {
    expect(pairs['ピチさん']).toBe('イチさん');
    expect(pairs['ニンジョウ']).toBe('南条');
  });

  test('confirmed でない項目・行き先が無い・行き先が正式名/replaceTo/altLabel の外、は使わない', () => {
    expect(pairs['コウボ']).toBeUndefined();
    expect(pairs['ユキサキ']).toBeUndefined();
    expect(pairs['ハズレ']).toBeUndefined();
    expect(table.skipped).toEqual({ noTarget: 1, badTarget: 1, conflict: 0, confusable: 0, correctWord: 0, shortKana: 0 });
  });

  test('★ 聞き違いが、別の項目の正しい語と同じ字なら使わない (正しく書かれた語を壊さない)', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "青山" ; skos:hiddenLabel "アオキ" ; org1:replaceTo "青山" ; org1:status "confirmed" .
org1:B a org1:Role ; rdfs:label "アオキ" ; org1:status "confirmed" .
`);
    expect(t.rules).toHaveLength(0);
    expect(t.skipped.correctWord).toBe(1);
    expect(applyHeardFixes('アオキです', t).text).toBe('アオキです');
  });

  test('同じ聞き違いが 2 項目にあり、片方の行き先が使えなければ、残った方でも直さない', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "青山" ; skos:hiddenLabel "マオ" ; org1:replaceTo "青山" ; org1:status "confirmed" .
org1:B a org1:Role ; rdfs:label "真尾" ; skos:hiddenLabel "マオ" ; org1:status "confirmed" .
`);
    expect(t.rules).toHaveLength(0);
    expect(t.skipped).toMatchObject({ noTarget: 1, conflict: 1 });
  });

  test('ひらがなだけの 2 字以下の聞き違いは使わない (助詞と見分けられない)', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "青井" ; skos:hiddenLabel "あお", "あおいさん" ; org1:replaceTo "青井" ; org1:status "confirmed" .
`);
    expect(t.rules.map((r) => r.heard)).toEqual(['あおいさん']);
    expect(t.skipped.shortKana).toBe(1);
  });

  test('同じ聞き違いで行き先が違う組は使わない。同じ行き先なら 1 つにまとめる', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "佐藤一" ; skos:hiddenLabel "サド", "ザトウ" ; org1:replaceTo "佐藤" ; org1:status "confirmed" .
org1:B a org1:Role ; rdfs:label "佐藤二" ; skos:hiddenLabel "ザトウ" ; org1:replaceTo "佐藤" ; org1:status "confirmed" .
org1:C a org1:Role ; rdfs:label "佐渡" ; skos:hiddenLabel "サド" ; org1:replaceTo "佐渡" ; org1:status "confirmed" .
`);
    const p = Object.fromEntries(t.rules.map((r) => [r.heard, r.to]));
    expect(p['ザトウ']).toBe('佐藤');
    expect(t.rules.filter((r) => r.heard === 'ザトウ')).toHaveLength(1);
    expect(p['サド']).toBeUndefined();
    expect(t.skipped.conflict).toBe(1);
  });

  test('混同注意の同じ組に聞き違いと行き先が両方あれば使わない', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:終礼 a org1:Role ; rdfs:label "終礼" ; skos:hiddenLabel "朝礼" ; org1:replaceTo "終礼" ; org1:status "confirmed" .
org1:組1 a org1:Confusable ; org1:confusableMember "朝礼", "終礼" .
`);
    expect(t.rules).toHaveLength(0);
    expect(t.skipped.confusable).toBe(1);
  });

  test('混同注意の型は表にも、守る語にも混ざらない (label も status も無い)', () => {
    const t = buildHeardFixTable(TTL + `
org1:組2 a org1:Confusable ; org1:confusableMember "マオヤマ", "別の語" .
`);
    expect(t.rules.map((r) => r.heard)).toContain('マオヤマ');
  });
});

describe('applyHeardFixes (整えた後の文に当てる)', () => {
  const table = buildHeardFixTable(TTL);

  test('聞き違いを行き先に置き換え、数を返す', () => {
    expect(applyHeardFixes('マオヤマ、聞こえますか。マオヤマ。', table)).toEqual({ text: '青山、聞こえますか。青山。', count: 2 });
  });

  test('当たらなければ 1 文字も変えない', () => {
    expect(applyHeardFixes('今日は晴れです。', table)).toEqual({ text: '今日は晴れです。', count: 0 });
  });

  test('もっと長い既知の語の一部として出ているところは置き換えない', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "田中" ; skos:hiddenLabel "ナカ" ; org1:replaceTo "田中" ; org1:status "confirmed" .
org1:B a org1:Location ; rdfs:label "ナカマチ" ; org1:status "confirmed" .
`);
    expect(applyHeardFixes('ナカマチに行く。ナカさんも。', t)).toEqual({ text: 'ナカマチに行く。田中さんも。', count: 1 });
  });

  test('★ 語の切れ目でないところは直さない (前が漢字・カタカナ / 後ろが漢字・カタカナ)。後ろが敬称なら直す', () => {
    // 2026-12-26 の 3,000 便の試しで、短い聞き違いが別の語の中で当たった形 (語は作りもの)
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "柊" ; skos:hiddenLabel "樫", "楠さん" ; org1:replaceTo "柊" ; org1:status "confirmed" .
`);
    expect(applyHeardFixes('確認、樫倉です。', t).count).toBe(0);
    expect(applyHeardFixes('松楠さんは何を。', t).count).toBe(0);
    expect(applyHeardFixes('マツ楠さんは何を。', t).count).toBe(0);
    expect(applyHeardFixes('あの楠さんでも。', t).text).toBe('あの柊さんでも。');
    expect(applyHeardFixes('樫君いる？', t).text).toBe('柊君いる？');
    expect(applyHeardFixes('樫、どうぞ。', t).text).toBe('柊、どうぞ。');
  });

  test('サロゲートの漢字 (2 つで 1 字) の後ろも、語の切れ目でないと見る', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "柊" ; skos:hiddenLabel "樫" ; org1:replaceTo "柊" ; org1:status "confirmed" .
`);
    expect(applyHeardFixes('𠮷樫です', t).count).toBe(0);
    expect(applyHeardFixes('樫𠮷です', t).count).toBe(0);
  });

  test('置き換えた後の文をもう一度は見ない (行き先の中の聞き違いを重ねて直さない)', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "アアイ" ; skos:hiddenLabel "アイ" ; org1:replaceTo "アアイ" ; org1:status "confirmed" .
`);
    expect(applyHeardFixes('アイ', t)).toEqual({ text: 'アアイ', count: 1 });
  });

  test('敬称: 行き先が敬称で終わり、直後にも敬称があれば重ねない', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "南条一郎" ; skos:altLabel "イチさん" ; skos:hiddenLabel "ピチ" ;
    org1:replacement [ org1:heard "ピチ" ; org1:to "イチさん" ] ; org1:status "confirmed" .
`);
    expect(applyHeardFixes('ピチさん、どうぞ。', t).text).toBe('イチさん、どうぞ。');
    expect(applyHeardFixes('ピチ、どうぞ。', t).text).toBe('イチさん、どうぞ。');
  });

  test('敬称: 聞き違いが敬称で終わり行き先に無ければ、聞き違いの敬称を残す', () => {
    const t = buildHeardFixTable(PREFIX + `
org1:A a org1:Role ; rdfs:label "青山" ; skos:hiddenLabel "マオヤマさん" ; org1:replaceTo "青山" ; org1:status "confirmed" .
`);
    expect(applyHeardFixes('マオヤマさん、どうぞ。', t).text).toBe('青山さん、どうぞ。');
  });

  test('聞き違いごとの行き先 (呼び名) で直す', () => {
    expect(applyHeardFixes('ピチさん、ニンジョウです。', table)).toEqual({ text: 'イチさん、南条です。', count: 2 });
  });
});

describe('heardFixFor (スイッチと organon.ttl の読み直し)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heardfix-'));
  const ttlPath = path.join(dir, 'organon.ttl');
  const saved = { sw: process.env.TRANSCRIPTION_HEARD_FIX, p: process.env.ORGANON_TTL_PATH };

  beforeEach(() => {
    __resetHeardFixCacheForTest();
    fs.writeFileSync(ttlPath, TTL);
    process.env.ORGANON_TTL_PATH = ttlPath;
  });
  afterAll(() => {
    if (saved.sw === undefined) delete process.env.TRANSCRIPTION_HEARD_FIX; else process.env.TRANSCRIPTION_HEARD_FIX = saved.sw;
    if (saved.p === undefined) delete process.env.ORGANON_TTL_PATH; else process.env.ORGANON_TTL_PATH = saved.p;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('★ 既定 (スイッチ無し) は 1 文字も変えない', () => {
    delete process.env.TRANSCRIPTION_HEARD_FIX;
    expect(heardFixFor('マオヤマです')).toEqual({ text: 'マオヤマです', count: 0 });
  });

  test('スイッチ ON なら直す', () => {
    process.env.TRANSCRIPTION_HEARD_FIX = '1';
    expect(heardFixFor('マオヤマです')).toEqual({ text: '青山です', count: 1 });
  });

  test('organon.ttl が変わったら表を作り直す', () => {
    process.env.TRANSCRIPTION_HEARD_FIX = '1';
    expect(heardFixFor('ソトヤマです').count).toBe(0);
    fs.writeFileSync(ttlPath, TTL + `
org1:外山 a org1:Role ; rdfs:label "外山" ; skos:hiddenLabel "ソトヤマ" ; org1:replaceTo "外山" ; org1:status "confirmed" .
`);
    expect(heardFixFor('ソトヤマです')).toEqual({ text: '外山です', count: 1 });
  });

  test('organon.ttl が無い・壊れているときは何もしない (補正を止めない)', () => {
    process.env.TRANSCRIPTION_HEARD_FIX = '1';
    process.env.ORGANON_TTL_PATH = path.join(dir, 'ない.ttl');
    expect(heardFixFor('マオヤマです')).toEqual({ text: 'マオヤマです', count: 0 });
    __resetHeardFixCacheForTest();
    process.env.ORGANON_TTL_PATH = ttlPath;
    fs.writeFileSync(ttlPath, 'これは turtle ではない {{{');
    expect(heardFixFor('マオヤマです')).toEqual({ text: 'マオヤマです', count: 0 });
  });

  test('fixFormattedText: ON なら直した文、OFF なら同じ文を返す', () => {
    process.env.TRANSCRIPTION_HEARD_FIX = '1';
    expect(fixFormattedText('m1', 'マオヤマです')).toBe('青山です');
    delete process.env.TRANSCRIPTION_HEARD_FIX;
    expect(fixFormattedText('m1', 'マオヤマです')).toBe('マオヤマです');
  });

  test('ORGANON_TTL_PATH が無ければ何もしない', () => {
    process.env.TRANSCRIPTION_HEARD_FIX = '1';
    delete process.env.ORGANON_TTL_PATH;
    expect(heardFixFor('マオヤマです')).toEqual({ text: 'マオヤマです', count: 0 });
  });
});
