import type { Task } from '../types';

/**
 * タスクの「元の会話」の行き先 (リファクタリングループ 10、11-30)。自分の一覧と「共有されたもの」の 2 か所に写しがあり、
 * 決まりが割れていた (共有は古い本体の欄なしを考えず、元の投稿が無くても説明の枠だけ出していた)。
 *
 * ★ 改善ループ 147: source_room_id が null で返るのは「元の部屋に持ち主 (共有では見る人) がいない」。そのときは出さない
 *   (タスクの部屋へ落とすと、別の部屋を開いて投稿が見つからない)。欄が無い古い本体のときだけタスクの部屋へ
 */
export interface SourceTarget { roomId: string; name: string; msgId: string }

export function sourceTarget(t: Pick<Task, 'source_message_ids' | 'room_id' | 'room_name'> & Partial<Pick<Task, 'source_room_id' | 'source_room_name'>>): SourceTarget | null {
  const msgId = t.source_message_ids?.[0];
  if (!msgId) return null;
  const roomId = 'source_room_id' in t ? (t.source_room_id ?? null) : t.room_id;
  if (!roomId) return null;
  const name = (roomId === t.room_id ? t.room_name : t.source_room_name) ?? '';
  return { roomId, name, msgId };
}
