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
 * ★ 画面の中の移動 (react-router の Link・navigate) は click を自分で受けるので、この既定には左右されない
 */
export function openLinksInNewTab(doc: Document = document): void {
  if (doc.querySelector('base[data-panel-links]')) return;
  const base = doc.createElement('base');
  base.target = '_blank';
  base.setAttribute('data-panel-links', '');
  doc.head.appendChild(base);
}
