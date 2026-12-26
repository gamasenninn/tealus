/**
 * 文字起こしの直しの決まり (窓 VoiceEditModal と吹き出しの中の直しで共通、docs/tealus_voice_ui_wireframe.md §7.1 約束 1)。
 *
 * ★ 決まりは 1 つ、比べる相手だけ呼び手が渡す:
 *   - 窓は「今の文」(store の最新の文字起こし) と比べる (今までの動きのまま)
 *   - 吹き出しは「開いたときの元の文」と比べる (他の人の直しで元の文が替わっても、何も打っていなければ保存しない)
 * ★ 変えていなければ保存しない (#379): 版が積まれると is_edited が立ち、「人が直した」の印が偽物になる
 */

/** 保存すべき文 (前後の空白を落としたもの)。保存しない (空・比べる相手と同じ) なら null */
export function pendingSave(editText: string, compareText: string): string | null {
  const text = editText.trim();
  if (!text || text === compareText.trim()) return null;
  return text;
}

/** 打った文が比べる相手と違うか (確定ボタンを押せるか・離れるときに知らせるか) */
export function isDirty(editText: string, compareText: string): boolean {
  return editText.trim() !== compareText.trim();
}
