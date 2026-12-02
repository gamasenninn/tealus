/**
 * ★ #496 投稿のタグの変化を部屋に知らせる (その投稿の今のタグ一覧を丸ごと)。
 *   それまでタグの口はどれも知らせを出さず、相手の画面は読み込み直すまで古いままだった。
 *   差分ではなく一覧を送るので、受け手は差し替えるだけでよい (順番が入れ替わっても壊れない)。
 *   ★ 知らせの失敗では変更を取り消さない (warn だけ)
 * ★ 構造改善 6-6 (2026-12-03): routes/tags.mts から移した。bot の口 (routes/bot.mts) が tags の口からこれを借りていた
 *   (配る仕事は services に置く、docs/03「層の決まり」)
 */
import { logger } from '../utils/logger.mts';
import { getIo } from '../io-registry.mts';
import { errorText } from '../utils/logFormat.mts';
import { tagsOfMessage } from './tagRepo.mts';

export async function announceMessageTags(messageId: string, roomId: string | undefined): Promise<void> {
  if (!roomId) return;
  try {
    getIo().to(roomId).emit('message:tags', { message_id: messageId, room_id: roomId, tags: await tagsOfMessage(messageId) });
  } catch (err) {
    logger.warn(`[tags] 知らせを出せませんでした (変更は済んでいます): message=${messageId} ${errorText(err)}`);
  }
}
