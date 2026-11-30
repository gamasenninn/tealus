/**
 * 人が手で書く JSON の設定ファイル (トリガー・見張り・別名・LINE の対応表・文字起こしの指針) を読む共通部分。
 *
 * ★ リファクタリングループ 2 (11-30): 先頭の BOM を外すのは見張り (watchdogs) だけだった。
 *   Windows のメモ帳などで保存すると BOM が付き、トリガーの設定は「JSON として読めません」で**全部止まった**。
 *   読み方を 1 か所にして、どの設定でも同じに扱う。
 */
import fs from 'node:fs';

/** 先頭の BOM (U+FEFF) を外す */
export const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** BOM を外してから JSON として読む (読めなければ投げる) */
export const parseJsonText = (text: string): unknown => JSON.parse(stripBom(text));

export type JsonFileResult =
  | { kind: 'missing' }
  | { kind: 'ok'; value: unknown; mtime: Date | null }
  | { kind: 'bad'; error: unknown; mtime: Date | null };

/**
 * 設定ファイルを読む。★ 無いのは正常 (未設定) なので投げない。読めない (権限・フォルダ) も 'missing' に入れる (以前の各読み手と同じ)。壊れているかどうかは呼ぶ側が警告の文面を決める。
 * mtime は「有効にした時刻」に使う側がある。取れなければ null
 */
export function readJsonFile(filePath: string): JsonFileResult {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { kind: 'missing' };
  }
  let mtime: Date | null = null;
  try { mtime = fs.statSync(filePath).mtime; } catch { mtime = null; }
  try {
    return { kind: 'ok', value: parseJsonText(text), mtime };
  } catch (error) {
    return { kind: 'bad', error, mtime };
  }
}

export const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
