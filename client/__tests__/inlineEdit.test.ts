import { describe, it, expect, afterEach } from 'vitest';
import { inlineEditEnabled, isInsideInlineEditor, INLINE_EDIT_KEY } from '../src/utils/inlineEdit';

/** #700 スイッチ (端末ごと・既定 OFF・PC だけ) と、吹き出しの外枠の操作を入力欄で止める判定 (§7.1 約束 6) */
const setPc = (pc: boolean) => {
  window.matchMedia = ((q: string) => ({ matches: pc && q.includes('pointer: fine'), media: q })) as unknown as typeof window.matchMedia;
};

describe('inlineEdit', () => {
  afterEach(() => localStorage.removeItem(INLINE_EDIT_KEY));

  it('既定は OFF。ON でも PC でなければ OFF', () => {
    setPc(true);
    expect(inlineEditEnabled()).toBe(false);
    localStorage.setItem(INLINE_EDIT_KEY, 'true');
    expect(inlineEditEnabled()).toBe(true);
    setPc(false);
    expect(inlineEditEnabled()).toBe(false);
  });

  it('入力欄の中かを見分ける', () => {
    const box = document.createElement('div');
    box.className = 'inline-edit';
    const ta = document.createElement('textarea');
    box.appendChild(ta);
    document.body.appendChild(box);
    expect(isInsideInlineEditor(ta)).toBe(true);
    expect(isInsideInlineEditor(document.body)).toBe(false);
    expect(isInsideInlineEditor(null)).toBe(false);
    box.remove();
  });
});
