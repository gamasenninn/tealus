/**
 * 表示用フォーマットの純関数。#342 系リファクタで各コンポーネントに散在していた
 * 時刻/再生時間フォーマットを集約 (テスト可能・単一実装)。
 */

/**
 * 秒 → "m:ss" (例 65 → "1:05")。0 / NaN / Infinity は "0:00"。
 * 音声の再生時間表示 (VoiceBubble / VoiceEditModal) 用。
 * ※ VoiceRecorder は "mm:ss" (分もゼロ詰め・ガード無し) の別書式なので対象外。
 */
export function formatDuration(s: number): string {
  if (!s || !isFinite(s)) return '0:00';
  const min = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${min}:${String(sec).padStart(2, '0')}`;
}

/**
 * ISO 日時文字列 → "HH:MM" (ja-JP, 2桁)。メッセージバブルの時刻表示用。
 * ※ RoomList は「今日=時刻 / それ以外=月日」の相対書式なので対象外。
 */
export function formatClockTime(dateStr: string): string {
  return new Date(dateStr).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
}

/**
 * ISO 日時文字列 → "今日" / "昨日" / "3日前" / "2週間前" / "5か月前" / "1年前" (#354)
 * 履歴一覧の「いつ使った指示か」の粗い目印。分単位の精度は要らないので日以下は切り捨てる。
 * 未来日時 (端末時計のずれ等) は "今日" に丸める。
 */
export function formatRelativeDay(dateStr: string): string {
  const then = new Date(dateStr).getTime();
  if (!isFinite(then)) return '';
  const days = Math.floor((Date.now() - then) / 86400000);
  if (days <= 0) return '今日';
  if (days === 1) return '昨日';
  if (days < 7) return `${days}日前`;
  if (days < 30) return `${Math.floor(days / 7)}週間前`;
  if (days < 365) return `${Math.floor(days / 30)}か月前`;
  return `${Math.floor(days / 365)}年前`;
}

/**
 * 見ている人の時刻での 'YYYY-MM-DD'。★ toISOString() は UTC なので使わない (日本の朝 9 時前が前の日になる)。
 * リファクタリングループ 8 (11-30): タスクの今日・日付の札・日付へ飛ぶ暦の 3 か所の写しを 1 つに
 */
export function localDateKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 日付 (と時刻)。今年でなければ年も出す (年をまたぐと「12月28日」がどの年か分からない。改善ループ 143・144)。
 * リファクタリングループ 8: 検索結果とホームのお知らせの 2 か所の写しを 1 つに
 */
export function formatDateSmartYear(dateStr: string, opts: { month: 'long' | 'short'; withTime?: boolean; now?: Date }): string {
  const d = new Date(dateStr);
  const year = d.getFullYear() !== (opts.now ?? new Date()).getFullYear() ? 'numeric' : undefined;
  const date = d.toLocaleDateString('ja-JP', { year, month: opts.month, day: 'numeric' });
  return opts.withTime ? `${date} ${formatClockTime(dateStr)}` : date;
}

/**
 * 管理画面の日時 'YYYY/MM/DD HH:MM' (year: false で 'MM/DD HH:MM')。見ている人の時刻。null・壊れた値は「—」。
 * リファクタリングループ 43 (12-01): アクセスログ・削除した投稿が同じ整形を写しで持ち、
 * 配達役の状態は 1 画面の中で「12/1」と「12/01」が混ざっていた
 */
export function formatAdminDateTime(ts: string | null | undefined, opts: { year?: boolean } = {}): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (!isFinite(d.getTime())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  const md = `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return opts.year === false ? md : `${d.getFullYear()}/${md}`;
}
