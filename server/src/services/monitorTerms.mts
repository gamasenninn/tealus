/**
 * 言葉のつながりの図の辞書 (docs/19 §3.1・§10 の 6、#693、2026-12-17)。
 *
 * ★ 辞書は organon 班のリポジトリのファイル。置き場所は本体の設定 MONITOR_TERMS_DIR で指す
 *   (<dir>/entries/<種類>/<言葉>.yaml)。無ければ空 = 画面は図を出さない。★ 会社の言葉は本体のリポジトリに入れない
 * ★ 言葉はファイル名 (term: の行は注釈つきのことがある)。aliases と links は [..] の並びか、字下げした「- 言葉」の縦並び
 * ★ 線は両端の言葉がある物だけ・向きを問わず 1 本・自分への線は捨てる (~/.tealus/monitor-design/onto_extract.py と同じ決め方)
 * ★ 組織の全員に同じものを返す (docs/19 §2 の 5・6)
 */
import fs from 'node:fs';
import path from 'node:path';

export interface MonitorTerm { id: string; kind: string; status: string; aliases: string[] }
export interface MonitorTerms { terms: MonitorTerm[]; links: Array<{ s: string; t: string }> }

const TTL_MS = 60_000;
let cache: { dir: string; at: number; value: MonitorTerms } | null = null;

export function _resetMonitorTermsCacheForTest(): void { cache = null; }

const clean = (t: string): string => t.split('#')[0].trim().replace(/^["']|["']$/g, '');

/**
 * aliases・links の並びを読む。書き方は 2 つ (監査 (4)、12-17: 実物の 28 ファイルが縦並びで、線が 60 本落ちていた):
 *   - 1 行・複数行の [..] (中に # のメモがあってよい)
 *   - キーの行が空で、次の行から字下げした「- 言葉」の縦並び
 */
function list(txt: string, key: string): string[] {
  const lines = txt.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at < 0) return [];
  const rest = lines[at].slice(key.length + 1).split('#')[0].trim();
  if (rest.startsWith('[')) {
    const out: string[] = [];
    let buf = rest.slice(1);
    for (let i = at; ; ) {
      const end = buf.indexOf(']');
      out.push(...(end >= 0 ? buf.slice(0, end) : buf).split(',').map(clean));
      if (end >= 0 || ++i >= lines.length) break;
      buf = lines[i].split('#')[0];
    }
    return out.filter(Boolean);
  }
  if (rest !== '') return [];
  const out: string[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const m = /^\s+-\s+(.*)$/.exec(lines[i]);
    if (m) { out.push(clean(m[1])); continue; }
    if (lines[i].trim() === '' || /^\s+#/.test(lines[i])) continue;
    break;
  }
  return out.filter(Boolean);
}

export function readMonitorTerms(dir: string): MonitorTerms {
  const entries = path.join(dir, 'entries');
  if (!fs.existsSync(entries)) return { terms: [], links: [] };
  const terms = new Map<string, MonitorTerm>();
  const rawLinks: Array<[string, string]> = [];
  for (const kind of fs.readdirSync(entries, { withFileTypes: true })) {
    if (!kind.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(entries, kind.name))) {
      if (!f.endsWith('.yaml')) continue;
      const txt = fs.readFileSync(path.join(entries, kind.name, f), 'utf8');
      const id = f.slice(0, -'.yaml'.length);
      const status = /^status:[ \t]*([^\s#]*)/m.exec(txt)?.[1] ?? '';   // ★ 値が空でも次の行を拾わない (監査 (4))
      terms.set(id, { id, kind: kind.name, status, aliases: list(txt, 'aliases') });
      for (const t of list(txt, 'links')) if (t !== id) rawLinks.push([id, t]);
    }
  }
  const seen = new Set<string>();
  const links: Array<{ s: string; t: string }> = [];
  for (const [a, b] of rawLinks) {
    if (!terms.has(a) || !terms.has(b)) continue;
    const [s, t] = a < b ? [a, b] : [b, a];
    const key = `${s}\u0000${t}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ s, t });
  }
  return { terms: [...terms.values()], links };
}

/** 設定の置き場所から読む (1 分しまっておく)。置き場所が無い・読めなければ空 */
export function loadMonitorTerms(now = Date.now()): MonitorTerms {
  const dir = process.env.MONITOR_TERMS_DIR || '';
  if (!dir) return { terms: [], links: [] };
  if (cache && cache.dir === dir && now - cache.at < TTL_MS) return cache.value;
  const value = readMonitorTerms(dir);
  cache = { dir, at: now, value };
  return value;
}
