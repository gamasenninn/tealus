/**
 * ルームトリガー: 設定の読み込みと検証 (#382 第 1 段)
 *
 * 設計は docs/06_ルームトリガー設計.md。**拡張を思いついたら先に §9「作らないもの」を読むこと。**
 *
 * ★ この module の姿勢: **黙って減らさない。**
 *   壊れた行は落とすが、必ず warn を返す。落として無言だと「設定したのに動かない」が
 *   沈黙になり、この機能がいちばん困る形で壊れる (docs/06 §6)。
 *
 * ★★ 判定のたびに読み直す = 再起動不要。前例は line-group-mappings.json (§4)。
 */
import path from 'node:path';
import { errorText } from '../utils/logFormat.mts';
import { readJsonFile, isNonEmptyString } from '../utils/jsonConfig.mts';

/**
 * 種別。★ text は **原則 許さない** —— ループ防止の本体 (docs/06 §6.1)。
 * ★★★★ 例外: `from_user_ids` を指定したトリガーだけ text を許す (§6.1.1、#433)。
 *   ★ 許可リストにエージェントを入れなければ **最初から材料でない**ので、
 *   ★★ types で禁じる必要が無くなる (= 目的は「エージェントの出力を材料にしない」)。
 */
export const ALLOWED_TYPES = ['image', 'video', 'voice', 'stamp', 'text'] as const;
export type TriggerType = (typeof ALLOWED_TYPES)[number];

export type TriggerWhen = 'immediate' | 'every' | 'schedule';

export interface RoomTrigger {
  id: string;
  room_id: string;
  /** 人が読むための併記。room_id が正 (§4.1) */
  room: string;
  types: TriggerType[];
  when: TriggerWhen;
  message: string;
  as_user_id: string;
  enabled: boolean;
  description: string;
  /** when === 'every' のみ */
  interval_minutes?: number;
  /** when === 'schedule' のみ。JST の HH:MM */
  at?: string;
  /**
   * ★★★★ 材料の供給元を名指しで許す (#433、docs/06 §4.0.1)。
   *
   * ★ 省略  … 従来どおり `u.is_bot = false` (= エージェントの投稿は材料にしない) かつ text 禁止
   * ★ 指定  … **この送信者の投稿だけ**が材料。`is_bot` は見ない。★★ text を許す
   *
   * ★★★ 書くのは user id。表示名は変わるが id は変わらない。
   */
  from_user_ids?: string[];
  /**
   * ★ 最後の該当投稿から これだけ静かになってから撃つ (#385)。既定 3 分。
   *
   * 朝礼は 直近 25 営業日のうち 3 日 (12%) が 動画 2 本以上だった。無しだと 2 本の日に 2 回撃つ。
   * 人は 2 本揃うのを待って 1 回打っている (10:38 に 2 本目 → 10:39 に打つ)。
   * `0` を明示すると従来どおり即時。
   */
  quiet_minutes: number;
}

/** ★ 静穏待ちの既定 (分)。実測 (朝礼: 2 本目の 1 分後に人が打つ) から 3 分 */
export const DEFAULT_QUIET_MINUTES = 3;

export interface LoadResult {
  triggers: RoomTrigger[];
  /** 落とした行の理由。呼び出し側が必ず warn として出すこと */
  warnings: string[];
  /**
   * ★ 設定ファイルの mtime = 「このトリガーを有効にした時刻」。
   *   まだ一度も撃っていないトリガーの起点に使う (roomTriggerDecide の bootstrapAt)。
   *   ファイルが無い / パース済みの値から読んだ場合は null。
   */
  mtime: Date | null;
}

export const CONFIG_PATH = path.join(import.meta.dirname, '..', '..', 'config', 'room-triggers.json');

/**
 * 自動投稿の印 (docs/06 §10)。
 *
 * ★ 2 行目に置く。接頭辞にすると `^@cc-` の先頭判定に当たらなくなり、
 *   **エージェントが起動しない** = 機能そのものが動かない。
 * ★★ 括弧の中は id。§3.1.1 でこの文字列が「前回撃った時刻」の検索キーになる。
 */
export function markFor(id: string): string {
  return `— 自動投稿 (room-triggers: ${id})`;
}

/** 投稿する本文。1 行目は message そのまま (mention 判定を壊さない) */
export function buildBody(t: RoomTrigger): string {
  return `${t.message}\n${markFor(t.id)}`;
}

/** 1 行を検証する。通れば RoomTrigger、駄目なら理由 */
function validate(raw: unknown, index: number): RoomTrigger | string {
  const where = `room-triggers[${index}]`;
  if (typeof raw !== 'object' || raw === null) return `${where}: オブジェクトではありません`;
  const r = raw as Record<string, unknown>;

  if (!isNonEmptyString(r.id)) return `${where}: id がありません`;
  if (!isNonEmptyString(r.room_id)) return `${where} (${r.id}): room_id がありません`;
  if (!isNonEmptyString(r.message)) return `${where} (${r.id}): message がありません`;
  // ★ 設定した人と名義は同じ人に限る (§5)。別々にできると他人名義で無人実行を仕込める
  if (!isNonEmptyString(r.as_user_id)) return `${where} (${r.id}): as_user_id がありません`;

  const when = r.when;
  if (when !== 'immediate' && when !== 'every' && when !== 'schedule') {
    return `${where} (${r.id}): when が immediate / every / schedule のいずれでもありません`;
  }

  // ★ from_user_ids は「配列でない」を弾く。★★ 空配列は「無い」と同じ扱い (§4.0.1)
  if (r.from_user_ids !== undefined && !Array.isArray(r.from_user_ids)) {
    return `${where} (${r.id}): from_user_ids は user id の配列です`;
  }
  const fromUserIds = Array.isArray(r.from_user_ids)
    ? (r.from_user_ids as unknown[]).filter((x): x is string => isNonEmptyString(x))
    : [];

  const types = Array.isArray(r.types) ? r.types : [];
  // ★ text を許さない = ループ防止の本体 (§6.1)。
  //   ★★★★ ただし from_user_ids があれば許す (§6.1.1) —— ★ 許可リストが同じ役を、より正確に果たす
  if (types.includes('text') && fromUserIds.length === 0) {
    return `${where} (${r.id}): types に text は許されません `
      + `(エージェントの返信で無限ループになります。★ from_user_ids で供給元を名指しすれば許されます)`;
  }
  const bad = types.find((t) => !ALLOWED_TYPES.includes(t as TriggerType));
  if (bad !== undefined) return `${where} (${r.id}): types に未知の種別 ${String(bad)} があります`;
  // schedule は時刻だけで撃つので types を要求しない
  if (when !== 'schedule' && types.length === 0) {
    return `${where} (${r.id}): types が空です (${when} は種別で絞ります)`;
  }

  if (when === 'every' && (typeof r.interval_minutes !== 'number' || r.interval_minutes <= 0)) {
    return `${where} (${r.id}): every には interval_minutes (正の数) が要ります`;
  }
  // ★ JST の HH:MM。UTC と混ぜない (§6)
  if (when === 'schedule' && !(isNonEmptyString(r.at) && /^([01]\d|2[0-3]):[0-5]\d$/.test(r.at))) {
    return `${where} (${r.id}): schedule には at (JST の HH:MM) が要ります`;
  }

  // ★ 静穏待ち。未指定は既定 3 分 (#385)。0 は「即時」の明示指定として通す
  if (r.quiet_minutes !== undefined
      && (typeof r.quiet_minutes !== 'number' || !Number.isFinite(r.quiet_minutes) || r.quiet_minutes < 0)) {
    return `${where} (${r.id}): quiet_minutes は 0 以上の数値です`;
  }

  return {
    id: r.id,
    room_id: r.room_id,
    room: isNonEmptyString(r.room) ? r.room : '',
    types: types as TriggerType[],
    // ★ 空なら undefined にする —— 「指定が無い」と「空配列」を下流で区別させない
    from_user_ids: fromUserIds.length > 0 ? fromUserIds : undefined,
    when,
    message: r.message,
    as_user_id: r.as_user_id,
    // ★ 既定は false。書き忘れで勝手に撃たない方が安全
    enabled: r.enabled === true,
    description: isNonEmptyString(r.description) ? r.description : '',
    quiet_minutes: typeof r.quiet_minutes === 'number' ? r.quiet_minutes : DEFAULT_QUIET_MINUTES,
    ...(when === 'every' ? { interval_minutes: r.interval_minutes as number } : {}),
    ...(when === 'schedule' ? { at: r.at as string } : {}),
  };
}

/** パース済みの値から読む (テストと loadTriggers の共通部分) */
export function loadTriggersFrom(parsed: unknown, mtime: Date | null = null): LoadResult {
  if (!Array.isArray(parsed)) {
    return { triggers: [], warnings: ['room-triggers.json が配列ではありません (全行を無視します)'], mtime };
  }
  const triggers: RoomTrigger[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  parsed.forEach((raw, i) => {
    const result = validate(raw, i);
    if (typeof result === 'string') {
      warnings.push(result);
      return;
    }
    // ★ id が重複すると印から前回発火を引けなくなる (§3.1.1/§4.0)
    if (seen.has(result.id)) {
      warnings.push(`room-triggers[${i}]: id ${result.id} が重複しています (後の行を無視します)`);
      return;
    }
    seen.add(result.id);
    triggers.push(result);
  });
  return { triggers, warnings, mtime };
}

/**
 * 設定ファイルを読む。
 *
 * ★ ファイルが無いのは正常 (トリガー未設定)。壊れているのは warn。
 *   **起動は止めない** —— トリガーの設定ミスで本体が上がらない方が高くつく。
 */
export function loadTriggers(configPath: string = CONFIG_PATH): LoadResult {
  // ★ mtime は「有効にした時刻」として使う。読めなければ null (= 従来どおりの挙動に落ちる)
  // ★ 先頭の BOM は外す (リファクタリングループ 2。以前は BOM 付きで全部止まった)
  const f = readJsonFile(configPath);
  if (f.kind === 'missing') return { triggers: [], warnings: [], mtime: null };
  if (f.kind === 'bad') {
    return { triggers: [], warnings: [`room-triggers.json が JSON として読めません: ${errorText(f.error)}`], mtime: f.mtime };
  }
  // ★ 検証が投げても起動は止めない (以前は JSON.parse と同じ try の中だった。例: types に toString の壊れた値)
  try {
    return loadTriggersFrom(f.value, f.mtime);
  } catch (err) {
    return { triggers: [], warnings: [`room-triggers.json が JSON として読めません: ${errorText(err)}`], mtime: f.mtime };
  }
}
