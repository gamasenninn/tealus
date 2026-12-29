/**
 * 汎用役職・敬称の表 (#326、2026-07-03)。これ単独では固有名詞でなく、人の別名でも頻度の手がかりにしない。
 *
 * ★ 2026-12-15 に server/src/services/glossaryRanker.mts から表だけを shared/ へ移した (構造の見直し 17)。
 *   使うのは agent-server の vocabContext (役職語を言葉の表に載せない)。本体の glossaryRanker は実行時にどこからも使われておらず、2026-12-30 に消した (#701)。
 *   それまで agent-server は本体のファイルを直接読み、Dockerfile で名指しで足していた。
 * ★ shared/ の決まり: 外を何も読まない (docs/03「パッケージの間」)。
 */
export const DEFAULT_ROLE_ALIASES: string[] = [
  '社長', '副社長', '会長', '専務', '常務', '部長', '次長', '課長', '係長', '主任',
  '店長', '所長', '専務取締役', 'ステージ社長',
];
