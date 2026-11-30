/**
 * 人が手で書く JSON (cc-aliases.json など) の読み方 (リファクタリングループ 16、12-01)
 * ★ 本体 server/src/utils/jsonConfig.mts の stripBom / parseJsonText の写し。包みをまたいだ import は CI の越境ガードで落ちるので写しで持つ
 *   (本体の cc-aliases は 11-30 に BOM を読めるようにしたが、こちらの写しは素の JSON.parse のままで、別名が全部効かなくなった)
 */

/** 先頭の BOM (U+FEFF) を外す */
export const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** BOM を外してから JSON として読む (読めなければ投げる) */
export const parseJsonText = (text: string): unknown => JSON.parse(stripBom(text));
