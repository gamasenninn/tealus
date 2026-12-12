/**
 * 部屋の AI 設定 (room_settings.json) に書いてよい項目と型 (改善ループ 161、2026-12-12)。
 *
 * ★ それまでは PUT は「空でない」、PATCH は「オブジェクト」だけを見て何でも書いた。
 *   enabled に文字列が入ると AI が黙って止まり (responseDecision は enabled を真偽で見る)、
 *   room_id などの名前の項目は部屋の一覧 (listAgentRooms) の表示を上書きできた。
 * ★ 項目は本番の 46 ファイルと、書く側 (client と dashboard の RoomSettings) の両方で数えた 6 つ。
 *   項目を足すときはここにも足す (古い画面の PUT は保存済みの全体を送り返すので、足し忘れると 400 になる)。
 * ★ 会話モードの道具 (voice_conversation_*) は DB の列で、このファイルには置かない。
 */
import { TTS_ENGINES } from './ttsRoom.mts';

const RESPONSE_MODES = new Set(['auto', 'all', 'mention', 'off']);
const ENGINES = new Set<string>(TTS_ENGINES.map((e) => e.id));
const MAX_TEXT = 200;
const MAX_SENDERS = 200;

const isShortString = (v: unknown) => typeof v === 'string' && v.length <= MAX_TEXT;

const CHECKS: Record<string, (v: unknown) => boolean> = {
  response_mode: (v) => typeof v === 'string' && RESPONSE_MODES.has(v),
  enabled: (v) => typeof v === 'boolean',
  tts_engine: (v) => typeof v === 'string' && ENGINES.has(v),
  tts_model_uuid: isShortString,
  tts_voice: isShortString,
  tts_read_senders: (v) => Array.isArray(v) && v.length <= MAX_SENDERS && v.every((x) => typeof x === 'string' && x.length <= 64),
};

/** 消すと AI が止まる項目 (dispatcher は保存済みの全体をそのまま使い、enabled が無いと「無効」になる) */
const NOT_REMOVABLE = new Set(['enabled', 'response_mode']);

/**
 * 問題があればその説明を、無ければ null を返す。
 * mode: 'put' は丸ごと置き換え (null は不可)、'patch' は重ねる (null = 消す。enabled と response_mode は消せない)
 */
export function checkRoomSettings(value: unknown, mode: 'put' | 'patch'): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '設定は項目と値のオブジェクトで送ってください';
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const check = Object.hasOwn(CHECKS, key) ? CHECKS[key] : undefined;
    if (!check) return `知らない項目です: ${key.slice(0, 40)}`;
    if (v === null) {
      if (mode === 'put' || NOT_REMOVABLE.has(key)) return `${key} は消せません`;
      continue;
    }
    if (!check(v)) return `${key} の値の形が違います`;
  }
  // ★ 改善ループ 162: PUT は丸ごと置き換えるので、消せない項目が無いと AI が黙って止まる (PATCH の null と同じ穴)
  if (mode === 'put') {
    for (const key of NOT_REMOVABLE) if (!Object.hasOwn(value, key)) return `${key} が必要です`;
  }
  return null;
}
