import type { FormValues } from './parseForm';

/**
 * フォームの書きかけの答えを、吹き出しが画面から外れても残す (改善ループ 163)。
 *
 * ★ 「✎ 開く」(formSource) は、指す投稿が読み込まれていなければ一覧をその投稿の周りに
 *   置き換える。フォームの吹き出しが外れて state が消え、書きかけの答えが全部消えていた。
 * ★ 端末には残さない (読み込み直しで消えてよい。答えは送るまで本人の手元の下書き)。
 *   窓を開いている間だけ、message.id ごとに持つ。
 */
const drafts = new Map<string, FormValues>();

export function getFormDraft(messageId: string): FormValues {
  return drafts.get(messageId) ?? {};
}

export function setFormDraft(messageId: string, values: FormValues): void {
  drafts.set(messageId, values);
}

export function clearFormDraft(messageId: string): void {
  drafts.delete(messageId);
}

/** ログアウトしたとき (改善ループ 167): 同じ窓で次にログインした人に、前の人の書きかけを見せない */
export function clearAllFormDrafts(): void {
  drafts.clear();
}
