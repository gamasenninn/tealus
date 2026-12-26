/**
 * #700 吹き出しの中で直す (PC だけの試し、docs/tealus_voice_ui_wireframe.md §7.1)。
 * スイッチは端末ごと (localStorage)・既定は OFF。PC (マウスとキーボード) でなければ ON でも今の窓のまま。
 */
export const INLINE_EDIT_KEY = 'inlineTranscriptEdit';

/** PC (マウスとキーボードの端末) か。窓 (VoiceEditModal) が入力欄へ自動で当てるかの判定と同じ */
export function isDesktopPointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

/** この端末で、音声メッセージの直しを吹き出しの中で開くか */
export function inlineEditEnabled(): boolean {
  try {
    return localStorage.getItem(INLINE_EDIT_KEY) === 'true' && isDesktopPointer();
  } catch {
    return false;
  }
}

/** 吹き出しの外枠の操作 (ダブルクリック・右クリック・長押し) を、入力欄の中では効かせない (§7.1 約束 6) */
export function isInsideInlineEditor(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('.inline-edit');
}
