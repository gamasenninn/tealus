/**
 * #509 親も同じ Tealus の画面 (マルチトークのパネル) の中で動いているか。
 *
 * ★ 別のサイトに埋め込まれた Tealus は false (そこでの通知まで止めない)。
 *   別のサイトの親は location を読むと例外になるので、読めなければ false。
 */
export function isEmbeddedInSameApp(win: Window = window): boolean {
  try {
    if (!win.top || win.top === win) return false;
    return win.top.location.origin === win.location.origin;
  } catch {
    return false;
  }
}

/**
 * 改善ループ 139: パネルの中で本文のリンクを押すと、パネル (iframe) そのものがそのページへ移っていた
 * (戻るボタンが無く、枠の中を断るサイトでは空になる)。パネルの中では、target の無いリンクを新しいタブで開く。
 * ★ 改善ループ 140: 最初は <base target="_blank"> にしたが、ページ内の「#」(脚注・目次) や mailto: まで新しいタブになった。
 *   押されたリンクを見て、http(s) のページへ移るものだけを新しいタブへ回す。画面が自分で受けた click (preventDefault 済み) は触らない
 */
export function shouldOpenInNewTab(a: HTMLAnchorElement): boolean {
  if (a.target || a.hasAttribute('download')) return false;
  const raw = a.getAttribute('href') ?? '';
  if (!raw || raw.startsWith('#')) return false;
  return a.protocol === 'http:' || a.protocol === 'https:';
}

let installed = false;
export function openLinksInNewTab(doc: Document = document): void {
  if (installed) return;
  installed = true;
  doc.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || !shouldOpenInNewTab(a)) return;
    e.preventDefault();
    window.open(a.href, '_blank', 'noopener');
  });
}
