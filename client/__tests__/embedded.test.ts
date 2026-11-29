/**
 * #509 親が同じ Tealus のパネルの中かを見分ける
 */
import { describe, it, expect, vi } from 'vitest';
import { isEmbeddedInSameApp } from '../src/utils/embedded';

describe('isEmbeddedInSameApp (#509)', () => {
  const self = { location: { origin: 'https://app.example' } };

  it('埋め込まれていなければ false', () => {
    const w = { ...self } as { top?: unknown; location: { origin: string } };
    w.top = w;
    expect(isEmbeddedInSameApp(w as never)).toBe(false);
  });

  it('★ 親が同じオリジン (マルチトークのパネル) なら true', () => {
    const w = { ...self, top: { location: { origin: 'https://app.example' } } };
    expect(isEmbeddedInSameApp(w as never)).toBe(true);
  });

  it('★ 親が別のサイトなら false (よそに埋め込まれた Tealus の通知は止めない)', () => {
    const w = { ...self, top: { location: { origin: 'https://other.example' } } };
    expect(isEmbeddedInSameApp(w as never)).toBe(false);
  });

  it('親のオリジンが読めない (別サイトで読むと例外) なら false', () => {
    const top = {};
    Object.defineProperty(top, 'location', { get: () => { throw new Error('SecurityError'); } });
    expect(isEmbeddedInSameApp({ ...self, top } as never)).toBe(false);
  });
});


describe('パネルの中のリンク (改善ループ 139・140)', () => {
  const link = (href: string, attrs: Record<string, string> = {}) => {
    const a = document.createElement('a');
    a.setAttribute('href', href);
    for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
    document.body.appendChild(a);
    return a;
  };

  it('★ http(s) のページへ移るリンクは新しいタブへ', async () => {
    const { shouldOpenInNewTab } = await import('../src/utils/embedded');
    expect(shouldOpenInNewTab(link('https://example.com/x'))).toBe(true);
    expect(shouldOpenInNewTab(link('/rooms/r1?msg=m1'))).toBe(true);
  });

  it('★ ページ内の「#」(脚注・目次)・mailto:・target 付き・download はそのまま', async () => {
    const { shouldOpenInNewTab } = await import('../src/utils/embedded');
    expect(shouldOpenInNewTab(link('#fn-1'))).toBe(false);
    expect(shouldOpenInNewTab(link('mailto:a@example.com'))).toBe(false);
    expect(shouldOpenInNewTab(link('https://example.com', { target: '_self' }))).toBe(false);
    expect(shouldOpenInNewTab(link('/media/x.pdf', { download: '' }))).toBe(false);
  });

  it('押したら新しいタブで開き、パネルは移らない', async () => {
    const { openLinksInNewTab } = await import('../src/utils/embedded');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openLinksInNewTab(document);
    const a = link('https://example.com/y');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    a.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith('https://example.com/y', '_blank', 'noopener');
    open.mockRestore();
  });
});
