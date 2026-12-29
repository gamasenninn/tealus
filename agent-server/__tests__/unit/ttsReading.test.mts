/**
 * #446 段 1 — 固有名詞の読みを TTS の前段で当てる (★ 1 語だけから始める)。
 *
 * ★ 経緯: OpenAI は「鹿沼」を **シカヌマ** と読む (★★ Aivis は カヌマ)。
 *   ★★★ `instructions` では直らないことを実測済み。★ 本文を書き換えるしかない。
 *
 * ★★★★ **一括置換は採らない。** 記憶に「決定論の前段補正は精度≈0%」の実績がある。
 *   ★ 辞書 259 語を一度に入れず、★★ **読み違えると確かめた語だけ**を表に足す。
 *
 * ★★ ここで固定したい性質は 4 つ:
 *   ① 表に在る語だけが変わる (★ 他は 1 文字も変わらない)
 *   ② 長い語が先に当たる (★★ 包含 22 組を壊さない)
 *   ③ 数字だけの語は対象外 (★★★ 「44」が term として登録されており 30 日で 292 回当たっていた)
 *   ④ 何をいくつ置換したかを返す (★ 黙って書き換えない)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyReadingHints, loadReadingHints, READING_PATTERNS } from '../../src/lib/tts-reading.mts';

describe('applyReadingHints — ★ 読みを当てる', () => {
  test('★ 表に在る語が読みに置き換わる', () => {
    const got = applyReadingHints('鹿沼の現場に行きます', { 鹿沼: 'カヌマ' });
    expect(got.text).toBe('カヌマの現場に行きます');
    expect(got.applied).toEqual([{ term: '鹿沼', reading: 'カヌマ', count: 1 }]);
  });

  test('★ 同じ語が複数回あれば全部置き換え、回数を返す', () => {
    const got = applyReadingHints('鹿沼から鹿沼へ', { 鹿沼: 'カヌマ' });
    expect(got.text).toBe('カヌマからカヌマへ');
    expect(got.applied[0].count).toBe(2);
  });

  test('★★ 表に無い語は 1 文字も変わらない', () => {
    const src = '宇都宮の現場に行きます';
    const got = applyReadingHints(src, { 鹿沼: 'カヌマ' });
    expect(got.text).toBe(src);
    expect(got.applied).toEqual([]);
  });

  test('★★★★ 長い語が先に当たる (★ 包含を壊さない)', () => {
    // ★ 鹿沼 ⊂ 鹿沼梱包。短い方が先に当たると「カヌマ梱包」になり、
    //   ★★ 表に在る「鹿沼梱包」の読みが使われなくなる。
    const got = applyReadingHints('鹿沼梱包に電話して', { 鹿沼: 'カヌマ', 鹿沼梱包: 'カヌマコンポウ' });
    expect(got.text).toBe('カヌマコンポウに電話して');
    expect(got.applied).toEqual([{ term: '鹿沼梱包', reading: 'カヌマコンポウ', count: 1 }]);
  });

  test('★★★ 数字だけの語は対象外 (★ 「44」は term として登録されている)', () => {
    const got = applyReadingHints('44 番の機械と 4444 円', { 44: 'ヨンヨン' });
    expect(got.text).toBe('44 番の機械と 4444 円');
    expect(got.applied).toEqual([]);
  });

  test('★★ 1 文字の語も対象外 (★ substring 雑音が大きすぎる)', () => {
    const got = applyReadingHints('川のそばで', { 川: 'カワ' });
    expect(got.text).toBe('川のそばで');
    expect(got.applied).toEqual([]);
  });

  test('★ 空文字・null で壊れない', () => {
    expect(applyReadingHints('', { 鹿沼: 'カヌマ' }).text).toBe('');
    expect(applyReadingHints(null as unknown as string, { 鹿沼: 'カヌマ' }).text).toBe('');
  });

  test('★ 渡す表が空なら 1 文字も変わらない (ファイルが無い採用者の既定)', () => {
    const got = applyReadingHints('架空町の現場に行きます', {});
    expect(got.text).toBe('架空町の現場に行きます');
    expect(got.applied).toEqual([]);
  });
});

/**
 * 2026-12-30 全体監査 — 表の中身はその会社の人名・地名なので repo に置かず、ファイルから読む。
 * ★ ここで固定したい性質: ① ファイルの組を読む ② 無い・壊れた・形違いは空の表 ③ 説明の欄 (_ で始まる) と文字列でない値は捨てる
 *   ④ repo の見本は架空の語だけで、読める形になっている
 * ★★ このマシンの実物 (config/tts-reading.json) には頼らない (docs/05: 試しはマシンに依らない)
 */
describe('loadReadingHints — ★ 表をファイルから読む', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-reading-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('★ ファイルの組を読む (BOM 付きでも)', () => {
    const f = path.join(dir, 'hints.json');
    fs.writeFileSync(f, String.fromCharCode(0xfeff) + JSON.stringify({ 架空町: 'カクウチョウ' }));
    expect(loadReadingHints(f)).toEqual({ 架空町: 'カクウチョウ' });
  });

  test('★★ 無い・壊れた・配列 → 空の表 (読み上げは止めない)', () => {
    expect(loadReadingHints(path.join(dir, 'none.json'))).toEqual({});
    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{ 壊れている');
    expect(loadReadingHints(broken)).toEqual({});
    const arr = path.join(dir, 'arr.json');
    fs.writeFileSync(arr, '["a"]');
    expect(loadReadingHints(arr)).toEqual({});
  });

  test('★ 説明の欄 (_ で始まる) と、文字列でない・空の値は捨てる', () => {
    const f = path.join(dir, 'hints.json');
    fs.writeFileSync(f, JSON.stringify({ _comment: '説明', 架空町: 'カクウチョウ', 数: 1, 空: '' }));
    expect(loadReadingHints(f)).toEqual({ 架空町: 'カクウチョウ' });
  });

  test('★★★ repo の見本は読める形で、架空の語だけ (この repo は PUBLIC)', () => {
    const example = path.join(import.meta.dirname, '../../config/tts-reading.example.json');
    const hints = loadReadingHints(example);
    expect(Object.keys(hints).sort()).toEqual(['山田太郎', '架空町'].sort());
    expect(applyReadingHints('架空町の山田太郎さん', hints).text).toBe('カクウチョウのヤマダタロウさん');
  });
});

/**
 * 2026-09-26 — 「数字 + 俵」を「数字 + ヒョウ」に (★ 語の表とは別の、形で当てる規則)。
 *
 * ★ 経緯: Gemini TTS が「7俵」を「ななたま」と読んだ (Flash / Lite 3 回中 2 回)。
 *   ★★ 「7ヒョウ」にした文は Lite で 3 回とも「ななひょう」と読めた (利用者が聞いて確認)。
 * ★★★ 「俵」1 文字は語の表に入れられない (1 文字は対象外) し、入れるべきでもない (米俵 / 土俵 を壊す)。
 *   → ★ **数字の直後だけ**に当てる。
 * ★ 聞いて確かめたのは 7 だけ。3俵 (さんびょう) などの音の変化は当てていない —— 「さんひょう」は
 *   少しずれるが、「たま」よりはよい。
 */
describe('applyReadingHints — ★ 形で当てる規則 (数字 + 俵)', () => {
  test('★ 7俵 → 7ヒョウ', () => {
    const got = applyReadingHints('7俵入る玄米冷蔵庫', {});
    expect(got.text).toBe('7ヒョウ入る玄米冷蔵庫');
    expect(got.applied).toEqual([{ term: '数字+俵', reading: '数字+ヒョウ', count: 1 }]);
  });

  test('全角数字・2 桁も当たる', () => {
    expect(applyReadingHints('７俵と12俵', {}).text).toBe('７ヒョウと12ヒョウ');
  });

  test('★★ 数字が前に無い 俵 は変えない (米俵 / 土俵)', () => {
    const got = applyReadingHints('米俵を土俵に置く', {});
    expect(got.text).toBe('米俵を土俵に置く');
    expect(got.applied).toEqual([]);
  });

  test('★ 語の表と一緒に当たる (鹿沼 + 7俵)', () => {
    expect(applyReadingHints('鹿沼へ7俵', { 鹿沼: 'カヌマ' }).text).toBe('カヌマへ7ヒョウ');
  });

  test('★★★★ 形の規則も **聞いて確かめたものだけ** (★ 黙って増やさない)', () => {
    expect(READING_PATTERNS.map((p) => p.label)).toEqual(['数字+俵']);
  });
});

