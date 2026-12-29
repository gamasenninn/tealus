/**
 * ★ 12-30 #701 の 5 (docs/18 §4.11、全体監査 2026-12-29「本番に出た LH が、部屋の指示…を読まない」)。
 * LH の前置きの後ろに足す知識を組み立てる。何を渡すかは振り分けの表 (promptKnowledge) に聞く:
 *   - LH_LOCAL_ROOM_KNOWLEDGE=1 なら経路 lhLocalRoom (部屋の指示・記憶・organon・語彙)
 *   - それ以外は経路 lhLocal (organon だけ。今までどおり)
 * 並びと見出しは v2 (lightV2 の前置き) と同じ: 部屋の指示 → 記憶 → organon → 語彙。
 * 読む条件も v2 と同じ: 部屋の指示と記憶は作業場所が分かるときだけ・organon は社内 DB の話のときだけ・語彙は言葉の表が要る依頼のときだけ。
 * 小さいモデルの枠を食わないよう、1 つずつ字数に上限 (organon の上限は organon 側)。
 * ★ 読むもの (loader) は呼ぶ側 (localBackend) から渡す。loader を直に読む file は #439 の網 (knowledgeWiringGuard) で凍結している
 */
import { partsFor, type RouteId } from '../lib/promptKnowledge.mts';

export interface KnowledgeLoaders {
  /** 部屋の指示 (G-1 の置き場の light_prompt.md)。無ければ null */
  roomPrompt: (workspacePath: string) => string | null;
  /** 作業場所の記憶 */
  memory: (workspacePath: string) => string;
  /** organon の SQL の手引き (頭の改行・見出しつきの塊。切られていれば空) */
  organon: () => string;
  /** 語彙 (別名 → 正規名。頭の改行・見出しつきの塊。切られていれば空) */
  vocab: () => string;
}

/** 1 つずつの上限 (字)。docs/18 §4.11。測ったら直す (§8 の 22) */
export const LH_KNOWLEDGE_LIMITS = { roomPrompt: 3000, memory: 2000, vocab: 3000 } as const;

export interface KnowledgePart { name: 'roomPrompt' | 'memory' | 'organon' | 'vocab'; chars: number; cut: boolean }

function clip(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  return { text: `${text.slice(0, max)}\n(長いので ${max} 字で切りました。全体は ${text.length} 字)`, cut: true };
}

/** 読めなかった (投げた) ら空にする。便は止めない */
function safely<T>(read: () => T, fallback: T, warn?: (msg: string) => void, what = ''): T {
  try { return read(); } catch (err) { warn?.(`[LH] ${what}を読めません: ${err instanceof Error ? err.message : String(err)}`); return fallback; }
}

export function lhKnowledge(o: {
  env: NodeJS.ProcessEnv;
  workspacePath?: string;
  /** 言葉の表が要る依頼か (v2 の knowledge) */
  knowledge: boolean;
  /** 社内 DB の話か (v2 の dbKnowledge) */
  dbKnowledge: boolean;
  load: KnowledgeLoaders;
  warn?: (msg: string) => void;
}): { route: RouteId; text: string; parts: KnowledgePart[] } {
  const route: RouteId = o.env.LH_LOCAL_ROOM_KNOWLEDGE === '1' ? 'lhLocalRoom' : 'lhLocal';
  const parts = partsFor(route);
  const out: string[] = [];
  const used: KnowledgePart[] = [];
  const ws = o.workspacePath;
  if (parts.includes('roomPrompt') && ws) {
    const raw = (safely(() => o.load.roomPrompt(ws), null, o.warn, '部屋の指示') ?? '').trim();
    if (raw) {
      const c = clip(raw, LH_KNOWLEDGE_LIMITS.roomPrompt);
      out.push(`\n\n## ルーム固有の指示\n${c.text}`);
      used.push({ name: 'roomPrompt', chars: raw.length, cut: c.cut });
    }
  }
  if (parts.includes('memory') && ws) {
    const raw = safely(() => o.load.memory(ws), '', o.warn, '記憶').trim();
    if (raw) {
      const c = clip(raw, LH_KNOWLEDGE_LIMITS.memory);
      out.push(`\n\n## 記憶\n${c.text}`);
      used.push({ name: 'memory', chars: raw.length, cut: c.cut });
    }
  }
  if (parts.includes('organon') && o.dbKnowledge) {
    const raw = safely(() => o.load.organon(), '', o.warn, 'organon の手引き');
    if (raw.trim()) {
      out.push(raw);
      if (route === 'lhLocalRoom') used.push({ name: 'organon', chars: raw.length, cut: false });
    }
  }
  if (parts.includes('vocab') && o.knowledge) {
    const raw = safely(() => o.load.vocab(), '', o.warn, '語彙');
    if (raw.trim()) {
      const body = raw.replace(/\s+$/, '');
      const c = clip(body, LH_KNOWLEDGE_LIMITS.vocab);
      out.push(c.text);
      used.push({ name: 'vocab', chars: body.length, cut: c.cut });
    }
  }
  return { route, text: out.join(''), parts: used };
}
