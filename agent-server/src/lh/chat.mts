/**
 * LH の対話の CLI (docs/18 §5.4、2026-12-20 小野さん「コマンド名だけで、聞いて認証をすすめ、会話を続けられる形。イメージは Claude Code」)。
 *
 *   lh                                  (agent-server/bin/lh.cmd)
 *   cd agent-server && npm run lh -- chat
 *
 * - 初めて・鍵の期限切れ・/login: ブラウザで「コマンドにログインする」(cliAuth.mts、docs/11 §5.6)
 * - 部屋: 前回の部屋 (無ければ選ぶ)。/room で選び直す
 * - 1 回 = run --local と同じ道 (runOnce)。前の回の問いと答えを依頼の頭に足す (historyBlock)。道具の結果は持ち越さない
 * - 箱で出来たファイルは今のフォルダ (上書きしない)。/post で直前の答えだけを部屋に出す (自動では出さない)
 * ★ この PC (agent-server がある PC) だけで動く。AI の道具は頼んだ人の「書かない鍵」で動く (本番の /lh と同じ見え方)
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeServer, type CliRoom, type CliState, type CliUser } from './cliAuth.mts';
import type { OutputFile } from './shellBox.mts';
import type { LoopEvent } from './localLoop.mts';
import type { ChatMessage } from './modelPort.mts';
import { splitMessage } from '../lib/splitMessage.mts';

export const MAX_POST = 4_000;
/** 部屋がこれより多ければ、名前の一部で絞ってから選ぶ */
export const ROOM_FILTER_OVER = 15;

export interface Turn { q: string; a: string }
export const HISTORY_TURNS = 6;
export const HISTORY_ANSWER_CHARS = 1_500;
export const HISTORY_TOTAL_CHARS = 6_000;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…(略)` : s);

/** これまでの会話 (新しい方から入るだけ。古い方から捨てる)。無ければ空 */
export function historyBlock(turns: Turn[]): string {
  const parts: string[] = [];
  let total = 0;
  for (const t of turns.slice(-HISTORY_TURNS).reverse()) {
    const p = `問: ${cut(t.q, HISTORY_ANSWER_CHARS)}\n答: ${cut(t.a, HISTORY_ANSWER_CHARS)}`;
    if (total + p.length > HISTORY_TOTAL_CHARS) break;
    parts.unshift(p);
    total += p.length;
  }
  return parts.length ? `## この CLI でのこれまでの会話 (古い順。今回の問いはこの続き)\n${parts.join('\n\n')}` : '';
}

export function composePrompt(turns: Turn[], q: string): string {
  const h = historyBlock(turns);
  return h ? `${h}\n\n## 今回の問い\n${q}` : q;
}

export type Line = { kind: 'empty' } | { kind: 'ask'; text: string } | { kind: 'cmd'; name: string; arg: string };
export const COMMANDS = ['help', 'room', 'new', 'post', 'skills', 'debug', 'think', 'login', 'logout', 'exit'] as const;

export function parseLine(raw: string): Line {
  const s = raw.trim();
  if (!s) return { kind: 'empty' };
  // ★ 12-20 小野さんの /POST が AI への問いになり、AI が「投稿しました」と答えた (実際は出していない)。
  //   大文字・全角 (日本語入力の ／ｐｏｓｔ) も同じコマンドとして受ける。中身 (arg) はそのまま
  const m = /^\/([a-z]+)(?:\s+(.*))?$/s.exec(s.replace(/^\S+/, (w) => w.normalize('NFKC').toLowerCase()));
  if (m && (COMMANDS as readonly string[]).includes(m[1])) return { kind: 'cmd', name: m[1], arg: (m[2] ?? '').trim() };
  return { kind: 'ask', text: s };
}

const TOOL_LABELS: Record<string, string> = {
  get_messages: '部屋の投稿を読んでいます',
  search_messages: '投稿を検索しています',
  list_rooms: '部屋の一覧を見ています',
  get_message_media: '添付を読んでいます',
  read_document: '文書を読んでいます',
  get_message_edit_history: '直した跡を見ています',
  calculate: '計算しています',
  run_python: 'Python を動かしています',
  list_room_files: '添付の一覧を見ています',
  put_file_in_work: '添付を箱に置いています',
  execute_sql: '社内 DB を引いています',
  search_objects: '社内 DB の表を見ています',
};
export function toolLine(name: string): string { return TOOL_LABELS[name] ?? `道具 ${name} を使っています`; }

/**
 * ★ 12-21 /debug (docs/18 §5.4「途中を詳しく見る」): ループの知らせ 1 つを画面の行に。
 * 0 = 出さない / 1 = 考え (/think のときだけある) だけ (道具の名前の行は onTool で今までどおり) / 2・3 = 1 回ごとに詳しく
 */
export const DEBUG_MAX = 3;
const HEAD = 200;
const oneLine = (s: string, n = HEAD) => cut(s.replace(/\s+/g, ' ').trim(), n);
const indent = (s: string, pad: string) => s.split(/\r?\n/).map((l) => `${pad}${l}`);
export function debugLines(e: LoopEvent, level: number): string[] {
  if (level <= 0) return [];
  const thought = e.kind === 'reply' && e.reasoning ? indent(`[考え] ${e.reasoning}`, '  ') : [];
  if (level === 1) return thought;
  switch (e.kind) {
    case 'call': return [`  ▶ ${e.step} 手目: モデルに聞く (${Math.round(e.timeoutMs / 1000)} 秒まで${e.final ? '・道具なしの最後の 1 回' : ''})`];
    case 'reply': return [
      `  ◀ ${e.seconds} 秒・読んだ ${e.promptTokens}・書いた ${e.outputTokens} トークン${e.cut ? '・★ 書く長さの上限で切れた' : ''}${e.toolCalls ? `・道具を ${e.toolCalls} つ呼ぶ` : ''}`,
      ...thought,
      ...(e.text.trim() ? [`    返事の頭: ${oneLine(e.text)}`] : []),
    ];
    case 'tool': return [`    引数: ${oneLine(JSON.stringify(e.args))}`];
    case 'result': return [`    → ${e.ok ? `${e.chars} 字${e.images ? `・画像 ${e.images} 枚` : ''}` : '失敗'}: ${oneLine(e.head)}`];
    case 'harness': return [`  ◆ ${e.note}`];
    case 'error': return [`  ✕ ${e.step} 手目: ${e.message}`];
  }
}

/** ★ 12-21 /debug 3: モデルに渡した会話の全部 (画像は枚数だけ) と最後の返事を、ファイルに書く文に */
export function conversationText(messages: ChatMessage[], last: { text: string; reasoning?: string } | null): string {
  const parts = messages.map((m) => {
    const head = `### ${m.role}${m.tool_name ? ` (${m.tool_name})` : ''}`;
    const calls = (m.tool_calls ?? []).map((c) => `道具の呼び出し: ${c.function.name} ${JSON.stringify(c.function.arguments)}`);
    const imgs = m.images?.length ? [`[画像 ${m.images.length} 枚]`] : [];
    return [head, m.content, ...calls, ...imgs].filter((s) => s !== '').join('\n');
  });
  if (last) parts.push(['### 最後の返事', ...(last.reasoning ? ['[考え]', last.reasoning, ''] : []), last.text].join('\n'));
  return `${parts.join('\n\n')}\n`;
}

/** ★ 12-21 起動の引数 (lh --debug 2) */
export function parseChatArgs(argv: string[]): { debug?: number } | { error: string } {
  const out: { debug?: number } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--debug(?:=(.*))?$/.exec(a);
    if (!m) return { error: `知らない引数です: ${a} (使えるのは --debug 0〜${DEBUG_MAX})` };
    const v = (m[1] ?? argv[++i])?.normalize('NFKC').trim();
    const n = Number(v);
    if (!v || !Number.isInteger(n) || n < 0 || n > DEBUG_MAX) return { error: `--debug には 0〜${DEBUG_MAX} の数を付けてください` };
    out.debug = n;
  }
  return out;
}

/** 今のフォルダに置く名前。★ 名前の中の道 (.. や区切り) は落とし、同じ名前があれば「名前 (2).拡張子」 */
export function freeName(dir: string, raw: string, exists: (p: string) => boolean = fs.existsSync): string {
  // ★ path.basename は Windows で「x:」をドライブと読むので、自分で最後の区切りの後ろを取る
  let base = (raw.replace(/\\/g, '/').split('/').pop() ?? '').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim();
  if (!base) base = 'file';
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length) || 'file';
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? `${stem}${ext}` : `${stem} (${n})${ext}`;
    if (!exists(path.join(dir, name))) return name;
  }
  throw new Error(`${base} の置き場の名前が決まりません`);
}

/** ★ 行頭の @ は全角に (AI の答えの @cc-x や @アシスタントで、部屋の誰かを起こさない) */
export function defuseMentions(s: string): string { return s.replace(/^[ \t]*@/gm, (m) => m.replace('@', '＠')); }

export function postText(userName: string, q: string, answer: string): string {
  const q1 = cut(q.replace(/\s+/g, ' ').trim(), 200);
  return defuseMentions(`(${userName} さんが CLI で LH に聞いた答え)\n問: ${q1}\n\n${answer}`);
}

/** ★ 12-20 スキル (docs/18 §4.10): 使った物 (名前・範囲・当たった言葉)。本文は入れない */
export interface TurnSkills { used: Array<{ name: string; scope: 'room' | 'global'; hits: string[] }>; dropped: string[] }
export interface TurnResult { answer: string | null; files: OutputFile[]; skippedFiles: string[]; recordDir: string; skills?: TurnSkills }
/** /skills で見せる物 */
export interface SkillListing { skills: Array<{ name: string; scope: 'room' | 'global'; description: string; mtime: string; hasQuestions: boolean; when: string[] }>; broken: Array<{ name: string; scope: 'room' | 'global'; reason: string }>; enabled: boolean }

/** ★ 12-20 スキルを選ぶ人の問い: この起動の前の問い (会話の持ち越しと同じ 6 回まで) + 今回。AI の答えは入れない */
export function skillQuestions(turns: Turn[], current: string): string[] {
  return [...turns.slice(-HISTORY_TURNS).map((t) => t.q), current];
}
const SCOPE_LABEL = { room: 'この部屋', global: '全部の部屋' } as const;
/** /skills の文 */
export function skillsText(l: SkillListing, last: TurnSkills | undefined): string {
  const lines: string[] = [];
  if (!l.enabled) lines.push('(スキルは切ってあります。LH_LOCAL_SKILLS=1 のときだけ使います)');
  lines.push(l.skills.length ? '使えるスキル:' : '使えるスキルはありません。');
  for (const s of l.skills) lines.push(`  ${s.name} [${SCOPE_LABEL[s.scope]}] ${s.description}${s.hasQuestions ? '' : ' (★ 測る問いが無い)'}
    いつ使う: ${s.when.join(', ') || '(なし = 自動では選ばない)'}・更新 ${s.mtime}`);
  if (l.broken.length) {
    lines.push('使えないスキル:');
    for (const b of l.broken) lines.push(`  ${b.name} [${SCOPE_LABEL[b.scope]}] ${b.reason}`);
  }
  if (last) {
    lines.push(last.used.length ? `直前の答えで使ったスキル: ${last.used.map((u) => `${u.name} (当たった言葉: ${u.hits.join(', ')})`).join('、')}` : '直前の答えで使ったスキル: なし');
    if (last.dropped.length) lines.push(`  字数の上限で外した物: ${last.dropped.join('、')}`);
  }
  return lines.join(String.fromCharCode(10));
}

export interface ChatDeps {
  say: (line: string) => void;
  /** 1 行もらう。終わり (Ctrl+D など) は null */
  ask: (prompt: string) => Promise<string | null>;
  defaultServer: string;
  load: () => CliState | null;
  save: (st: CliState) => void;
  clear: () => void;
  login: (server: string) => Promise<{ token: string; user: CliUser }>;
  whoami: (server: string, token: string) => Promise<CliUser | null>;
  rooms: (server: string, token: string) => Promise<CliRoom[]>;
  /** token = 本人のログインの鍵 (鍵の口で本人を確かめてもらうため) */
  run: (a: { room: CliRoom; user: CliUser; token: string; prompt: string; onTool: (name: string) => void; /** ★ 12-20 スキルを選ぶ人の問い */ questions: string[];
    /** ★ 12-21 /debug: ループの途中の知らせ */ onEvent: (e: LoopEvent) => void; /** ★ 12-21 /think: 考えを入れて聞く */ think: boolean }) => Promise<TurnResult>;
  /** ★ 12-21 起動のときのデバッグのレベル (lh --debug N。無ければ 1) */
  debugLevel?: number;
  /** ★ 12-21 /debug 3: 会話の全部をファイルに書き、場所を返す (本人だけ読めるフォルダ。絞れなければ投げる) */
  writeDebug?: (text: string) => string;
  /** ★ 12-20 /skills: この部屋で使えるスキル */
  listSkills?: (room: CliRoom) => SkillListing;
  /** その人がその部屋のメンバーか (★ /post の前に確かめる。AI の名前で出すので、本人が入っていない部屋には出さない) */
  isMember: (room: CliRoom, user: CliUser) => Promise<boolean>;
  /** 部屋に文を 1 つ出す (AI の名前。本番の /lh と同じ出口) */
  postMessage: (room: CliRoom, text: string) => Promise<void>;
  /** 部屋にファイルを 1 つ出す */
  postFile: (room: CliRoom, file: OutputFile) => Promise<void>;
  outDir: string;
  writeFile: (file: string, data: Buffer) => void;
  /** 回の途中か (Ctrl+C の扱いに使う) */
  setBusy?: (busy: boolean) => void;
  /**
   * ★ 12-20 小野さん「A」(docs/18 §5.4): シェルの箱の置き場を会話と同じ長さにする。
   * begin = 問いの前 (番の箱を替える。中身が消えていたら知らせる文を返す)、reset = 置き場を消す (次の問いで新しく作る)
   */
  box?: { begin: () => Promise<string | null>; reset: () => Promise<void> };
}

const HELP = [
  'ことばで頼むと、LH (この PC の AI) が答えます。前の問いの続きとして聞けます。',
  '  (ログインを消しても、ブラウザのログアウトと同じく鍵そのものは期限まで生きます)',
  '  /room    部屋を選び直す',
  '  /new     会話を消して最初から',
  '  /post    直前の答え (とファイル) を部屋に出す',
  '  /skills  この部屋で使えるスキルと、直前の答えで使ったスキル',
  `  /debug N 途中をどこまで見せるか (0 答えだけ / 1 道具の名前 (既定) / 2 1 回ごとに詳しく / 3 2 + 渡した会話の全部をファイルに)`,
  '  /think   モデルの考えを入れて聞く/切る (入れると遅くなり、答えも変わる)',
  '  /login   ログインし直す',
  '  /logout  ログインを消す',
  '  /exit    終わる',
].join('\n');

export async function chatMain(d: ChatDeps): Promise<number> {
  let st = d.load();
  if (!st) {
    d.say('初めて使います。ふだんブラウザで開いている Tealus のアドレスを入れてください。');
    const raw = await d.ask(`Tealus のアドレス [${d.defaultServer}]: `);
    if (raw === null) return 0;
    const server = normalizeServer(raw.trim() || d.defaultServer);
    if (!server) { d.say('アドレスの形が正しくありません (例 https://tealus.example.com)'); return 2; }
    st = { server };
  }
  let state: CliState = st;

  const doLogin = async (): Promise<boolean> => {
    try {
      const prev = state.user?.id;
      const r = await d.login(state.server);
      state = { ...state, token: r.token, user: r.user };
      if (state.room && prev !== r.user.id) delete state.room;   // ★ 別の人 (か、前の人が分からない) なら部屋は選び直す
      d.save(state);
      d.say(`${r.user.display_name} さんとしてログインしました。`);
      return true;
    } catch (err) {
      d.say(`ログインできませんでした: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };
  /** 鍵がまだ使えるか (止めた人・期限切れなら入り直す) */
  const ensureUser = async (): Promise<CliUser | null> => {
    if (state.token) {
      try {
        const u = await d.whoami(state.server, state.token);
        if (u) { state.user = u; return u; }
        d.say('ログインの期限が切れています。');
      } catch (err) {
        d.say(`本体に届きません: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    }
    return (await doLogin()) ? state.user ?? null : null;
  };
  const chooseRoom = async (): Promise<boolean> => {
    let rooms: CliRoom[];
    try { rooms = await d.rooms(state.server, state.token!); } catch (err) { d.say(err instanceof Error ? err.message : String(err)); return false; }
    if (!rooms.length) { d.say('入っている部屋がありません。'); return false; }
    // ★ 12-20 小野さんの初回で 64 部屋が並んだ。多いときは名前の一部で絞ってから番号で選ぶ
    if (rooms.length > ROOM_FILTER_OVER) {
      const q = await d.ask(`部屋の名前の一部 (${rooms.length} 部屋。Enter で全部): `);
      if (q === null) return false;
      const word = q.trim().toLowerCase();
      if (word) {
        const hit = rooms.filter((r) => r.name.toLowerCase().includes(word));
        if (!hit.length) { d.say(`「${q.trim()}」を名前に含む部屋がありません。`); return false; }
        if (hit.length === 1) {
          state.room = hit[0];
          d.save(state);
          d.say(`部屋: ${state.room.name}`);
          return true;
        }
        rooms = hit;
      }
    }
    rooms.forEach((r, i) => d.say(`  ${String(i + 1).padStart(2)}. ${r.name}`));
    const raw = await d.ask('部屋の番号: ');
    if (raw === null) return false;
    const n = Number(raw.trim());
    if (!Number.isInteger(n) || n < 1 || n > rooms.length) { d.say('番号が違います。'); return false; }
    state.room = rooms[n - 1];
    d.save(state);
    d.say(`部屋: ${state.room.name}`);
    return true;
  };

  if (!(await ensureUser())) return 1;
  if (!state.room && !(await chooseRoom())) return 1;
  d.say(`部屋: ${state.room!.name}  (/help で使い方)`);

  let turns: Turn[] = [];
  let last: { q: string; r: TurnResult } | null = null;
  let debugLevel = d.debugLevel ?? 1;
  let think = false;
  // ★ 監査 1 周目 任意: 会話の持ち主。鍵が切れて別の人が入り直したら、前の人の会話と答えを捨てる
  let owner = state.user?.id;
  // ★ 12-20: 人が替わったら箱の置き場も消す (前の人の添付・作った物を次の人の答えに混ぜない)
  const sameOwner = async (u: CliUser) => { if (owner !== u.id) { turns = []; last = null; owner = u.id; await d.box?.reset(); } };
  try {
  for (;;) {
    const raw = await d.ask('> ');
    if (raw === null) return 0;
    const line = parseLine(raw);
    if (line.kind === 'empty') continue;
    if (line.kind === 'cmd') {
      if (line.name === 'exit') return 0;
      if (line.name === 'help') d.say(HELP);
      else if (line.name === 'debug') {
        if (!line.arg) d.say(`いまのデバッグのレベル: ${debugLevel} (/debug 0〜${DEBUG_MAX} で変える)`);
        else {
          const v = line.arg.normalize('NFKC').trim();
          const n = Number(v);
          if (!/^\d$/.test(v) || n > DEBUG_MAX) d.say(`デバッグのレベルは 0〜${DEBUG_MAX} の数です。`);
          else { debugLevel = n; d.say(`デバッグのレベルを ${n} にしました。`); }
        }
      }
      else if (line.name === 'think') {
        think = !think;
        d.say(think ? '考えを入れて聞きます (遅くなり、答えもいつもと変わります。考えた分も 1 回に書く長さの上限に数えます)。もう一度 /think で切ります。' : '考えを切りました (いつもの条件に戻りました)。');
      }
      else if (line.name === 'skills') {
        if (!d.listSkills || !state.room) d.say('スキルの一覧を出せません。');
        else { try { d.say(skillsText(d.listSkills(state.room), last?.r.skills)); } catch (err) { d.say(`スキルを読めません: ${err instanceof Error ? err.message : String(err)}`); } }
      }
      else if (line.name === 'new') { turns = []; last = null; await d.box?.reset(); d.say('会話を消しました。'); }
      // ★ 12-20: 部屋を替えたら箱も空にする (前の部屋の添付を次の部屋の答えに混ぜない)
      else if (line.name === 'room') { if (await chooseRoom()) { turns = []; last = null; await d.box?.reset(); } }
      else if (line.name === 'login') { if (await doLogin()) { turns = []; last = null; owner = state.user?.id; await d.box?.reset(); } }
      else if (line.name === 'logout') { d.clear(); d.say('ログインを消しました。'); return 0; }
      else if (line.name === 'post') {
        if (!last?.r.answer) { d.say('出す答えがありません。'); continue; }
        const user = await ensureUser();
        if (!user) continue;
        await sameOwner(user);
        if (!last || !state.room) { d.say('人が替わったので、前の人の答えは出しません。'); continue; }
        const room = state.room;
        const toPost = last;
        try {
          if (!(await d.isMember(room, user))) { d.say(`${user.display_name} さんは「${room.name}」のメンバーではないので出しません。`); continue; }
        } catch (err) { d.say(`出せませんでした: ${err instanceof Error ? err.message : String(err)}`); continue; }
        // ★ 本番の /lh と同じ切り方。切れ目ごとに行頭の @ を全角に (切れ目の直後が次の投稿の行頭になる)
        const text = postText(user.display_name, toPost.q, toPost.r.answer!);
        const chunks = (text.length > MAX_POST ? splitMessage(text, MAX_POST) : [text]).map(defuseMentions).filter((c) => c.trim());
        let sent = 0;
        const failed: string[] = [];
        d.setBusy?.(true);   // ★ 監査 2 周目 任意: 何通かに分けて出す途中の Ctrl+C で前半だけ出て終わらない
        try {
          try {
            for (const c of chunks) { await d.postMessage(room, c); sent++; }
          } catch (err) {
            d.say(`出せませんでした (${chunks.length} 通のうち ${sent} 通まで出ました): ${err instanceof Error ? err.message : String(err)}`);
            if (sent > 0) last = null;   // 途中まで出たものを、もう一度 /post で二重に出さない
            continue;
          }
          last = null;   // 同じ答えを 2 回出さない
          for (const f of toPost.r.files) {
            try { await d.postFile(room, f); } catch { failed.push(f.name); }
          }
        } finally { d.setBusy?.(false); }
        d.say(`「${room.name}」に出しました。${failed.length ? ` 出せなかったファイル: ${failed.join('、')}` : ''}`);
      }
      continue;
    }
    const user = await ensureUser();
    if (!user) continue;
    await sameOwner(user);
    if (!state.room && !(await chooseRoom())) continue;
    d.setBusy?.(true);
    let r: TurnResult;
    const level = debugLevel;
    // ★ 12-21 /debug 3: 最後に聞いたときの会話と最後の返事 (回の終わりにファイルへ)
    let sent: ChatMessage[] | null = null;
    let lastReply: { text: string; reasoning?: string } | null = null;
    const onEvent = (e: LoopEvent) => {
      if (e.kind === 'call') { sent = e.messages; lastReply = null; }
      if (e.kind === 'reply') lastReply = { text: e.text, ...(e.reasoning ? { reasoning: e.reasoning } : {}) };
      for (const l of debugLines(e, level)) d.say(l);
    };
    try {
      const note = await d.box?.begin();
      if (note) d.say(note);
      if (think) d.say('(考えを入れて聞いています (遅くなり、答えもいつもと変わります)。/think で切れます)');
      d.say('考えています…');
      r = await d.run({ room: state.room!, user, token: state.token!, prompt: composePrompt(turns, line.text), questions: skillQuestions(turns, line.text), onTool: (name) => { if (level >= 1) d.say(`  · ${toolLine(name)}`); }, onEvent, think });
    } catch (err) {
      d.say(`走らせられませんでした: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    } finally {
      d.setBusy?.(false);
      if (level >= 3 && sent) {
        try {
          if (!d.writeDebug) throw new Error('この CLI では書けません');
          d.say(`  (渡した会話の全部: ${d.writeDebug(conversationText(sent, lastReply))})`);
        } catch (err) { d.say(`  (会話のファイルを書けません: ${err instanceof Error ? err.message : String(err)})`); }
      }
    }
    d.say('');
    d.say(r.answer ?? '(答えが返りませんでした)');
    for (const f of r.files) {
      try {
        const name = freeName(d.outDir, f.name);
        d.writeFile(path.join(d.outDir, name), f.data);
        d.say(`  ファイル: ${path.join(d.outDir, name)}`);
      } catch (err) { d.say(`  ファイルを置けません ${f.name}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    for (const s of r.skippedFiles) d.say(`  出せなかったファイル: ${s}`);
    if (r.answer) {
      turns.push({ q: line.text, a: r.answer });
      last = { q: line.text, r };
      d.say('  (/post で部屋に出せます)');
    }
  }
  } finally {
    // ★ 12-20: 終わるとき (/exit・/logout・Ctrl+D) に箱の置き場を消す
    await d.box?.reset();
  }
}
