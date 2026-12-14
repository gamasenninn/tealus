/**
 * App Badge (PWA ホーム画面アイコンの未読数バッジ) — Badging API ラッパー
 *
 * iOS Safari 16.4+ (PWA installed) / Chrome / Edge 81+ で対応。
 * Firefox は未対応 (silent fail で OK)。
 *
 * 二経路で更新:
 *   1. foreground: Socket.IO `message:new` → roomStore.fetchRooms → syncBadgeFromRooms
 *   2. background: Service Worker push event → navigator.setAppBadge (custom-sw.js)
 */
import type { Room } from '../types';

export function setBadge(count: number): void {
  if (typeof navigator === 'undefined') return;
  if (!('setAppBadge' in navigator)) return;
  try {
    if (count && count > 0) {
      navigator.setAppBadge(count).catch(() => {});
    } else {
      navigator.clearAppBadge().catch(() => {});
    }
  } catch {
    // Badging API 例外は silent fail (非対応 / 権限なし等)
  }
}

export function syncBadgeFromRooms(rooms: Room[] | null | undefined): void {
  // ★ 12-13 フォーム 5: 自分の一覧から隠した部屋 (#655) は数えない (一覧からは消えるのにバッジだけ数が残った)。本体のプッシュの数も同じ (services/push.mts)
  const total = (rooms || []).reduce((sum, r) => sum + (r.is_hidden ? 0 : Number(r.unread_count) || 0), 0);
  setBadge(total);
}
