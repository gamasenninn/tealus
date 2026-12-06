/**
 * 接続の記録に添える端末の印 (2026-10-23 改善ループ 11 回目)
 *
 * ★ 1 人が端末を何台も持つ (通知の宛先 7 本の人がいる)。接続の記録に名前しか無いと、
 *   短い接続を繰り返しているのがどの端末か分からなかった。UA と通り方だけ添える (IP は CF の中継なので添えない)
 */
export function clientLabel(handshake: { headers: Record<string, string | string[] | undefined> }, transport: string | undefined): string {
  const raw = handshake.headers['user-agent'];
  const ua = (Array.isArray(raw) ? raw[0] : raw) || '';
  const clipped = (ua.length > 120 ? ua.slice(0, 120) + '…' : ua).replace(/\s+/g, ' ') || '-';
  return `transport=${transport || '-'} ua=${clipped}`;
}

/**
 * 接続の記録に添える画面の版 (改善ループ 155)。
 *
 * ★ 画面を新しくビルドしても、新しくなるのは更新のバナーを押した窓だけで、開きっぱなしの古い版の窓が 1 日以上残る。
 *   古い窓には新しい直しが効かないが、記録からは「どの窓が古いか」が分からなかった (12-06。管理者 1 人の窓 4 枚のうち 3 枚が古い、は間接の読み)。
 * ★ 画面からの自己申告なので、記録に残すだけ (判断には使わない)。字の種類と長さを絞る (記録の 1 行を割らない・好きな字を書かせない)。
 *   送ってこない窓 (この直しより前の版) は build=-
 */
export function buildLabel(auth: unknown): string {
  const raw = (auth as { build?: unknown } | null | undefined)?.build;
  const text = typeof raw === 'string' ? raw.replace(/[^0-9A-Za-z :._-]/g, '').slice(0, 40).trim() : '';
  return `build=${text || '-'}`;
}
