/**
 * ★ 12-18 LH「外に出さない」の札のある部屋の振り分け (docs/18 §4.9、小野さん「A でよい」)。
 *
 * 札のある部屋では、今の振り分け (route) を通さない。route は決まりで決まらないと本文ごと外の小さいモデル
 * (AGENT_ROUTER_MODEL) に聞くため。答えるのは手元の AI (processLightLH) だけで、
 *   - /deep (ディープは外の AI) は断る
 *   - 先頭 % (ほかの部屋への頼み = 委譲・統合) は断る
 *   - /light・/light2 は外して手元の AI へ
 * 「ディープ向きの言葉」(DEEP_PATTERNS) だけで断ることはしない (頼んだ人は /deep を付けていない)
 */
export const LOCAL_ONLY_DEEP_REFUSED = 'この部屋は「外に出さない」部屋なので、/deep (外の AI) は使えません。/deep を付けずに頼むと、手元の AI が答えます。';
export const LOCAL_ONLY_DELEGATION_REFUSED = 'この部屋は「外に出さない」部屋なので、ほかの部屋への頼み (%部屋名) は使えません。';

export type LocalOnlyRoute = { kind: 'lh'; prompt: string } | { kind: 'refuse'; message: string };

export function localOnlyRoute(prompt: string): LocalOnlyRoute {
  const trimmed = prompt.trim().replace(/^(?:@\S+\s+)+/, '');   // router の stripLeadingMentions と同じ
  if (trimmed.startsWith('%')) return { kind: 'refuse', message: LOCAL_ONLY_DELEGATION_REFUSED };
  if (trimmed === '/deep' || trimmed.startsWith('/deep ')) return { kind: 'refuse', message: LOCAL_ONLY_DEEP_REFUSED };
  if (trimmed.startsWith('/light2 ')) return { kind: 'lh', prompt: trimmed.slice(8).trim() };
  if (trimmed.startsWith('/light ')) return { kind: 'lh', prompt: trimmed.slice(7).trim() };
  return { kind: 'lh', prompt: trimmed };
}

/**
 * ★ 12-19 小野さん「/LH 今確かめてみたい」: 札が無い部屋でも、先頭の /lh (大小どちらも) を付けた 1 回だけ、
 * 札の部屋と同じ道 (手元の AI だけ・外に落とさない) を通す。/lh を外した残りを返す。/lh でなければ null
 */
export function lhCommand(prompt: string): string | null {
  const trimmed = prompt.trim().replace(/^(?:@\S+\s+)+/, '');
  const m = /^\/lh(?:\s+|$)/i.exec(trimmed);
  return m ? trimmed.slice(m[0].length).trim() : null;
}
