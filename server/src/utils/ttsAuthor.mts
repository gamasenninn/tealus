/**
 * 読み上げの配信 (tts:speak / tts:audio) に「書いた人」を添える (2026-12-12 改善ループのフォーム 7 番 A。docs/07 §3.4)。
 *
 * ★ 部屋の設定で人を「読み上げる送り主」に選ぶと、配るのは agent-server (機械の口座) なので sender_id は機械になり、
 *   本人の端末でも自分の投稿が読み上げられた。agent-server が書いた人を渡し、画面はそれが自分なら読まない。
 * ★ 形の違うものは添えない (= 今までどおり読む)。添える値は画面の判定にしか使わない。
 */
import { isUuid } from './uuid.mts';

export function ttsAuthorField(v: unknown): { author_id?: string } {
  return isUuid(v) ? { author_id: v } : {};
}
