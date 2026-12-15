/**
 * 人が手で書く JSON (設定ファイル・cc-aliases.json など) の読み方の芯: 先頭の BOM を外してから読む。
 *
 * ★ 2026-12-15 に shared/ へ (構造の見直し 17)。それまでは本体 (server/src/utils/jsonConfig.mts)・agent-server・配達役が
 *   写しを 3 つ持ち、テストで文字を比べていた (11-30 に本体だけ BOM を読めるようにし、agent-server の写しは素の JSON.parse のまま
 *   別名が全部効かなくなった、リファクタリングループ 16)。
 * ★ shared/ の決まり: 外を何も読まない (docs/03「パッケージの間」)。ファイルを読む部分 (node:fs) は本体の jsonConfig に残す。
 */

/** 先頭の BOM (U+FEFF) を外す */
export const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** BOM を外してから JSON として読む (読めなければ投げる) */
export const parseJsonText = (text: string): unknown => JSON.parse(stripBom(text));
