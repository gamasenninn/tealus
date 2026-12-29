/**
 * LH 段階 0 (docs/18 §7 の 0) — CLI の run: 今の v2 を試験の部屋で 1 回流し、答えと記録を手元に残す。
 *
 *   cd agent-server && npm run lh -- run --room <部屋の ID> --as <利用者の ID> [--as-name <表示名>] [--until <投稿 ID>] [--tools-from <部屋の ID>] [--stages] [--no-apps] "依頼文"
 *   --until: 直近をその投稿までにする (問題の束の材料が 1 つの試験の部屋に並ぶため、12-16)。★ AI が自分で get_messages を呼べば後の投稿も見える
 *     区切りがあるときは、依頼の投稿を「★今回の依頼」として直近の先頭に足す (本番なら部屋にある行。12-16 1 回目の問い 1 で欠けていた)
 *   --tools-from: その部屋に足してある道具 (社内 DB など) を、その回だけ読むだけの形で借りる (lh/borrowTools)
 *   --stages: ① 見立て と ④ 確かめ を v2 の前後に足す (段階 2、lh/stages・docs/18 §7.0)。無ければ段階 0 の動き (v2 だけ)
 *   --no-assess: 案 A (12-18)。① をやめ、前提の決まりを ③ の後ろに足し、④ は決まった条件で確かめる (--stages を含む)
 *   --no-apps: ChatGPT 口座の連携 (codex_apps) を切る (12-16 小野さん「試験で確かめるだけ」)。無ければ本番と同じ
 *   依頼文は投稿のまま書く (`@アシスタント …`)。本番と同じく AI の名前の mention を外したものが依頼になり、投稿の形は直近の行に使う
 *
 * ★ 守り (どれか 1 つでも欠けたら走らない):
 *   1. 鍵の口 (agent-server POST /lh/requester-key、routes/lhRequesterKey.mts) から頼んだ人の「書かない鍵」をもらう。
 *      もらえなければ走らない (自分で鍵を作ると agent-server の中継が知らず、頼んだ人がいないと絞らない口に落ちる、§4.7)
 *   2. --as の人がその部屋のメンバーかを本体に聞く。違えば走らない (直近はアシスタントの口座で読むので、確かめないと #564 を回り込める)
 *   3. v2 には noWrite (read-only・シェル止め)・出口 (部屋に出さない)・記録の移し先 (本番の部屋の置き場に混ぜない) を必ず渡す
 * ★ 依頼文は本番と同じ部品 (dispatcher の assembleLightRequest) で作る。振り分けより前 (自動投稿の印・mention の除去・委譲) は通さない
 * ★ 記録は ~/.tealus/local-harness/runs/<時刻>-<部屋>/ (公開の repo に部屋の中身を入れない、docs/18 §8 の 11)
 * ★ 段階 0 は試験の部屋・試験の口座だけで回す (画像づくりの OpenAI 直呼びなど、まだ止まっていないものがある)
 */
import fs from 'node:fs';
import { restrictDir } from './shellBox.mts';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAsRequester } from '../lib/requesterContext.mts';
import type { WebhookMessage } from '../types.mts';
import type { ProcessLightV2Args, LightV2ToolResult } from '../agents/lightV2.mts';
import { borrowTools } from './borrowTools.mts';
import { runStaged, type Ask, type StageLine, type StagedLimits } from './stages.mts';
import type { LocalRunResult } from './localRun.mts';
import type { LoopEvent } from './localLoop.mts';
import type { OutputFile, Workspace } from './shellBox.mts';

export interface RunArgs { room: string; as: string; asName: string; until?: string; toolsFrom?: string; stages?: boolean; noAssess?: boolean; local?: boolean; noApps?: boolean; prompt: string; /** ★ 12-20 対話の CLI: 本人のログインの鍵 (鍵の口で本人を確かめてもらう。コマンドの引数からは受けない) */ userToken?: string }

export function parseRunArgs(argv: string[]): RunArgs | { error: string } {
  let room = '', as = '', asName = '', until: string | undefined, toolsFrom: string | undefined, stages = false, noAssess = false, local = false, noApps = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--room') room = argv[++i] ?? '';
    else if (a === '--as') as = argv[++i] ?? '';
    else if (a === '--as-name') asName = argv[++i] ?? '';
    else if (a === '--until') until = argv[++i] ?? '';
    else if (a === '--tools-from') toolsFrom = argv[++i] ?? '';
    else if (a === '--stages') stages = true;
    else if (a === '--no-assess') { stages = true; noAssess = true; }   // ★ 12-18 案 A: ① をやめる (--stages を含む)
    else if (a === '--no-apps') noApps = true;
    else if (a === '--local') local = true;   // ★ 12-18 段階 4 1 周目: ③ を手元の Ollama で (lh/localRun)
    else rest.push(a);
  }
  if (!room) return { error: '--room <部屋の ID> が要ります' };
  if (!as) return { error: '--as <利用者の ID> が要ります (頼んだ人に絞らないと走らせません)' };
  if (until === '') return { error: '--until <投稿 ID> の ID がありません' };
  if (toolsFrom === '') return { error: '--tools-from <部屋の ID> の ID がありません' };
  if (local && stages) return { error: '--local は --stages / --no-assess と一緒には使えません (段階 4 の 1 周目は ③ だけ)' };
  const prompt = rest.join(' ').trim();
  if (!prompt) return { error: '依頼文が要ります' };
  return { room, as, asName: asName || '試験', ...(until ? { until } : {}), ...(toolsFrom ? { toolsFrom } : {}), ...(stages ? { stages } : {}), ...(noAssess ? { noAssess } : {}), ...(local ? { local } : {}), ...(noApps ? { noApps } : {}), prompt };
}

type Post = { kind: 'status'; status: string; message?: string } | { kind: 'message'; content: string };

export interface RunDeps {
  /** ★ 12-20: userToken = 本人のログインの鍵 (試験の口座でない本人に出してもらう)・localRun = 手元の AI の印を頼む (--local のときだけ) */
  fetchKey: (userId: string, opts?: { userToken?: string; localRun?: boolean }) => Promise<{ url: string }>;
  isRoomMember: (roomId: string, userId: string) => Promise<boolean>;
  workspacePathFor: (roomId: string) => string;
  assemble: (a: { roomId: string; message: WebhookMessage; userPrompt: string; workspacePath: string; recentUntil?: string }) => Promise<{ prompt: string; knowledge: boolean; dbKnowledge: boolean }>;
  processLight: (a: ProcessLightV2Args) => Promise<string | null>;
  warm: () => Promise<void>;
  /** 本番と同じく、AI の名前の mention を外す (dispatcher の extractPrompt) */
  stripMention: (text: string) => Promise<string>;
  /** その部屋に足してある道具 (_room-configs の mcp_config.json、${VAR} は実体にしたもの) */
  loadRoomTools: (roomId: string) => Record<string, Record<string, unknown>>;
  /** ③ を枠で止める (lightRegistry.cancel: 中断の印 + その部屋の作業場所の codex を落とす。本番の「止める」と同じ道) */
  cancelRun: (roomId: string) => void;
  /** 試験用: 枠を差し替える */
  stageLimits?: StagedLimits;
  /** ★ 12-18 --local: ③ を手元のモデルで。鍵の URL (中継) と借りた道具 (読むだけの dbhub) を渡す */
  runLocal?: (a: { request: string; keyUrl: string; borrowed: Record<string, Record<string, unknown>>; dbKnowledge: boolean; knowledge?: boolean; onToolCall?: (name: string, args: Record<string, unknown>) => void; onEvent?: (e: LoopEvent) => void; think?: boolean; workspace?: Workspace; roomId?: string; workspacePath?: string; questions?: string[] }) => Promise<LocalRunResult>;
  /** ① ④ のモデルの口 (道具なし)。--stages のときだけ使う */
  ask: (workingDirectory: string) => Ask;
  recordRoot: string;
  now: () => Date;
}

/** ★ 12-20 対話の CLI (docs/18 §5.4) が使う: 道具を呼ぶ前の知らせ (--local のときだけ) */
export interface RunHooks { onToolCall?: (name: string, args: Record<string, unknown>) => void; /** ★ 12-20 対話の CLI: 起動のあいだ使い続ける置き場 (--local のときだけ使う) */ workspace?: Workspace; /** ★ 12-20 スキルを選ぶ人の問い (CLI は前の問い + 今回。無ければ --prompt だけ) */ questions?: string[];
  /** ★ 12-21 /debug: ループの途中の知らせ (--local のときだけ) */ onEvent?: (e: LoopEvent) => void;
  /** ★ 12-21 /think: 考えを入れて聞く (--local のときだけ。条件が変わる) */ think?: boolean }

export async function runOnce(args: RunArgs, d: RunDeps, hooks: RunHooks = {}): Promise<{ answer: string | null; recordDir: string; posts: Post[]; files: OutputFile[]; skippedFiles: string[]; skills?: LocalRunResult['skills'] }> {
  let key: { url: string };
  try {
    key = await d.fetchKey(args.as, { ...(args.userToken ? { userToken: args.userToken } : {}), localRun: args.local === true });
  } catch (err) {
    throw new Error(`頼んだ人の鍵がもらえないので走らせません (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!(await d.isRoomMember(args.room, args.as))) {
    throw new Error(`--as の人 (${args.as}) は部屋 ${args.room} のメンバーではないので走らせません`);
  }

  const workspacePath = d.workspacePathFor(args.room);
  fs.mkdirSync(workspacePath, { recursive: true });   // 文脈の取得を通さないので、新しい試験の部屋にはフォルダが無い

  const started = d.now();
  // ★ 12-16: 名前は日本時間 (UTC だと夜の試しが前の日の名前に見えた)。中の meta.json の at は今までどおり UTC の ISO
  const stamp = new Date(started.getTime() + 9 * 3600_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  const recordDir = path.join(d.recordRoot, 'runs', `${stamp}-${args.room.slice(0, 8)}`);
  fs.mkdirSync(recordDir, { recursive: true });
  restrictDir(path.dirname(recordDir));   // ★ 12-19 監査 1 周目: 記録 (答え・作ったファイル) も本人だけ (CodexSandboxUsers の読みを外す)

  // ★ 12-16 --tools-from: ほかの部屋の道具を読むだけの形で借りる (lh/borrowTools)。1 つも借りられなければ走らない
  let borrowed: ReturnType<typeof borrowTools> | undefined;
  if (args.toolsFrom) {
    borrowed = borrowTools(d.loadRoomTools(args.toolsFrom), recordDir);
    if (Object.keys(borrowed.servers).length === 0) {
      throw new Error(`--tools-from の部屋 ${args.toolsFrom} から借りられる道具がありません (借りられるのは読むだけにできる dbhub だけ。借りなかった: ${borrowed.skipped.join(', ') || 'なし'})`);
    }
  }

  const message: WebhookMessage = {
    id: `lh-run-${stamp}`,
    type: 'text',
    content: args.prompt,   // 投稿のまま (直近の「★今回の依頼」の行に使う)
    created_at: started.toISOString(),
    sender: { id: args.as, display_name: args.asName } as WebhookMessage['sender'],
  };
  const userPrompt = await d.stripMention(args.prompt);
  const req = await d.assemble({ roomId: args.room, message, userPrompt, workspacePath, ...(args.until ? { recentUntil: args.until } : {}) });

  await d.warm();
  const posts: Post[] = [];
  // ★ 12-17 (§7.0.1 の 2): ③ の道具の名前と成否 (何回目の ③ か付き)。前提が崩れる問いで「何を読んで何が失敗したか」を記録から追うため
  const tools: Array<{ run: number } & (LightV2ToolResult | { kind: 'local'; name: string; ok: boolean })> = [];
  let runNo = 0;
  const output = {
    pushStatus: async (_roomId: string, status: string, msg?: string) => { posts.push({ kind: 'status', status, ...(msg !== undefined ? { message: msg } : {}) }); },
    pushMessage: async (_roomId: string, content: string) => { posts.push({ kind: 'message', content }); },
    onToolResult: (t: LightV2ToolResult) => { tools.push({ run: runNo, ...t }); },
  };
  const t0 = Date.now();
  const runV2 = (prompt: string, suppressAutoPost: boolean) => runAsRequester(args.as, () => (runNo++, d.processLight({
    roomId: args.room,
    prompt,
    workspacePath,
    knowledge: req.knowledge,
    dbKnowledge: req.dbKnowledge,
    suppressAutoPost,   // ★ 段階 0 は答えも出口へ (部屋には出ない)。--stages では文を受け取り、最後の答えだけ出口へ
    output,
    noWrite: true,
    rolloutDir: recordDir,
    tealusApiUrl: key.url,
    ...(borrowed ? { extraMcpServers: borrowed.servers as ProcessLightV2Args['extraMcpServers'] } : {}),
    ...(args.noApps ? { noApps: true } : {}),
  })));
  let answer: string | null;
  let stageLines: StageLine[] | undefined;
  let local: LocalRunResult | undefined;
  if (args.local) {
    if (!d.runLocal) throw new Error('--local の口がありません');
    local = await d.runLocal({ request: req.prompt, keyUrl: key.url, borrowed: (borrowed?.servers ?? {}) as Record<string, Record<string, unknown>>, dbKnowledge: req.knowledge && req.dbKnowledge, knowledge: req.knowledge, ...(hooks.onToolCall ? { onToolCall: hooks.onToolCall } : {}), ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}), ...(hooks.think !== undefined ? { think: hooks.think } : {}), ...(hooks.workspace ? { workspace: hooks.workspace } : {}), roomId: args.room, workspacePath, questions: hooks.questions ?? [args.prompt] });
    answer = local.answer;
    for (const s of local.loop.steps) for (const t of s.tools) tools.push({ run: 1, kind: 'local', name: t.name, ok: t.ok });
    if (answer) await output.pushMessage(args.room, answer);
  } else if (args.stages) {
    // ★ ④ は道具の結果を見られないので、③ が道具を使ったか (途中表示の「考え中」「空に戻す」以外) を渡す (12-16 2 回目: 道具で読んだ答えを「根拠の無い言い切り」にしていた)
    let from = 0;
    const r = await runStaged(req.prompt, {
      ask: d.ask(recordDir),
      run: async (p, budgetMs) => {
        from = posts.length;
        let cut = false;
        const timer = setTimeout(() => { cut = true; d.cancelRun(args.room); }, budgetMs);
        try {
          const a = await runV2(p, true);
          return cut ? { answer: null, timedOut: true } : { answer: a };
        } finally {
          clearTimeout(timer);
        }
      },
      toolsOfLastRun: () => posts.slice(from).flatMap((p) => (p.kind === 'status' && p.status !== 'thinking' && p.status !== 'idle' ? [p.message ?? p.status] : [])),
      now: () => Date.now(),
      ...(d.stageLimits ? { limits: d.stageLimits } : {}),
      ...(args.noAssess ? { assess: false } : {}),
    });
    answer = r.answer;
    stageLines = r.lines;
    if (answer) await output.pushMessage(args.room, answer);
    else if (r.timedOut) await output.pushMessage(args.room, '時間内に終わらなかったので止めました。もう一度頼むか、時間がかかる依頼は /deep を付けて頼んでください。');
    fs.writeFileSync(path.join(recordDir, 'stages.jsonl'), r.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  } else {
    answer = await runV2(req.prompt, false);
  }
  const seconds = Math.round((Date.now() - t0) / 100) / 10;

  fs.writeFileSync(path.join(recordDir, 'request.md'), req.prompt);
  fs.writeFileSync(path.join(recordDir, 'answer.md'), answer ?? '');
  // ★ 12-19 シェルの箱で出来たファイル (LH_LOCAL_SHELL=1)。試しなので部屋には出さず、記録のフォルダに置く
  if (local?.files?.length) {
    fs.mkdirSync(path.join(recordDir, 'files'), { recursive: true });
    for (const f of local.files) fs.writeFileSync(path.join(recordDir, 'files', path.basename(f.name)), f.data);
  }
  fs.writeFileSync(path.join(recordDir, 'meta.json'), JSON.stringify({
    room: args.room, as: args.as, asName: args.asName, ...(args.until ? { until: args.until } : {}),
    ...(borrowed ? { toolsFrom: { room: args.toolsFrom, borrowed: Object.keys(borrowed.servers), skipped: borrowed.skipped } } : {}),
    prompt: args.prompt, at: started.toISOString(), seconds,
    knowledge: req.knowledge, dbKnowledge: req.dbKnowledge, noWrite: true, ...(args.noApps ? { noApps: true } : {}), ...(args.noAssess ? { noAssess: true } : {}),
    ...(local ? { local: {
      model: local.model, ...(local.vision !== undefined ? { vision: local.vision } : {}), ...(local.imageRedo ? { imageRedo: true } : {}), stopped: local.loop.stopped, ...(local.loop.error ? { error: local.loop.error } : {}), refused: local.refused, shown: local.shown ?? [],
      maxPromptTokens: Math.max(0, ...local.loop.steps.map((s) => s.promptTokens)),
      truncatedSuspect: local.loop.steps.some((s) => s.truncatedSuspect),
      steps: local.loop.steps,
      ...(local.check ? { check: local.check } : {}),
      ...(local.added ? { added: local.added } : {}),
      ...(local.skills ? { skills: local.skills } : {}),   // ★ 12-20 名前・sha256・更新時刻・当たった言葉だけ (本文は写さない)
      ...(hooks.think !== undefined ? { think: hooks.think } : {}),   // ★ 12-21 /think で走らせた回を後で見分ける (監査 20 周目の 2)
      ...(local.specHints === false ? { specHints: false } : {}),   // ★ 12-20 測りの形 ③ の印 (監査 8 周目)
    } } : {}),
    ...(stageLines ? { stages: stageLines.map((l) => ({ stage: l.stage, ...(l.attempt ? { attempt: l.attempt } : {}), seconds: l.seconds, ok: l.ok })) } : {}),
    tools,
    posts,
  }, null, 2));
  return { answer, recordDir, posts, files: local?.files ?? [], skippedFiles: local?.skippedFiles ?? [], ...(local?.skills ? { skills: local.skills } : {}) };
}

/** 本物の部品をつないだ依存 (重い部品は走らせるときだけ読む) */
export async function defaultDeps(): Promise<RunDeps> {
  const config = await import('../config.mts');
  const botApi = await import('../lib/botApi.mts');
  const { assembleLightRequest, extractPrompt } = await import('../webhook/dispatcher.mts');
  const { processLightV2, askCodexNoTools } = await import('../agents/lightV2.mts');
  const { warmTealusMcpLaunch } = await import('../lib/tealusMcpLaunch.mts');
  const lightRegistry = await import('../agents/lightRegistry.mts');
  const { loadRoomMcpServers } = await import('../lib/roomMcpConfig.mts');
  const agents = fs.readdirSync(config.WORKSPACE_ROOT, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => e.name);
  const agentId = process.env.LH_AGENT_ID || (agents.length === 1 ? agents[0] : '');
  if (!agentId) throw new Error(`作業場所の agentId が 1 つに決まりません (${agents.length} 個)。LH_AGENT_ID で指定してください`);
  return {
    fetchKey: async (userId, opts = {}) => {
      const secret = process.env.LH_CLI_SECRET || '';
      if (secret.length < 16) throw new Error('LH_CLI_SECRET が設定されていません');
      const r = await fetch(`http://127.0.0.1:${config.PORT}/lh/requester-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-lh-secret': secret },
        body: JSON.stringify({ user_id: userId, ...(opts.userToken ? { user_token: opts.userToken } : {}), ...(opts.localRun ? { local_run: true } : {}) }),
      });
      // ★ 12-20 監査 3 周目 任意: 断った理由も出す (13:36 の初回は「403」だけで、試験の口座だけだと分からなかった)
      if (!r.ok) { const e = await r.json().catch(() => ({})) as { error?: unknown }; throw new Error(`鍵の口が ${r.status} を返しました${typeof e.error === 'string' ? ` (${e.error})` : ''}`); }
      const j = await r.json() as { url?: string };
      if (!j.url) throw new Error('鍵の口の答えに url がありません');
      return { url: j.url };
    },
    isRoomMember: (roomId, userId) => botApi.isRoomMember(roomId, userId),
    workspacePathFor: (roomId) => path.join(config.WORKSPACE_ROOT, agentId, roomId),
    assemble: (a) => assembleLightRequest(a),
    processLight: (a) => processLightV2(a),
    warm: () => warmTealusMcpLaunch(),
    loadRoomTools: (roomId) => loadRoomMcpServers<Record<string, unknown>>(path.join(config.WORKSPACE_ROOT, agentId, roomId), { tag: 'LH' }),
    stripMention: async (text) => {
      const name = (await botApi.login()).user?.display_name;   // 本番の handler が使う名前と同じ (登録の display_name)
      return typeof name === 'string' && name ? extractPrompt(text, name) : text;
    },
    cancelRun: (roomId) => { lightRegistry.cancel(roomId); },
    ask: (workingDirectory) => (prompt, schema, timeoutMs) => askCodexNoTools(prompt, schema, timeoutMs, { workingDirectory }),
    // ★ 12-18 段階 4 1 周目 (docs/18 §7 の段階 4): ③ を手元の Ollama で。CLI から直接呼ぶ (agent-server の口に並ぶのは段階 5、§4.7)
    // ★ 12-18 段階 4: ③ を手元の Ollama で。本物の部品のつなぎは localBackend.mts (本番の差し替え口 'lh' と同じもの、docs/18 §7.3 ①)
    runLocal: async (a) => (await import('./localBackend.mts')).runLocalReal(a),
    recordRoot: path.join(os.homedir(), '.tealus', 'local-harness'),
    now: () => new Date(),
  };
}

/** eval / grade の本物の部品 (手元の AI は runOnce --local、社内 DB は --tools-from と同じく読むだけで借りる) */
async function evalMain(cmd: 'eval' | 'grade', rest: string[]): Promise<number> {
  const ev = await import('./evalRun.mts');
  const { parseQuestionSet } = await import('./evalSet.mts');
  const d = await defaultDeps();
  let local = true;   // eval --codex のときだけ false (本番と同じ Codex の枠を使う)
  const deps: import('./evalRun.mts').EvalDeps = {
    root: d.recordRoot,
    now: () => new Date(),
    log: (line) => console.log(line),
    protect: (dir) => restrictDir(path.dirname(dir)),   // runs/ と同じく本人だけ
    // ★ 12-23 GPU の札 (docs/18 §6.12): 次の問いの前で札が外れるまで待つ
    waitGpu: async () => { const g = await import('./gpuBusy.mts'); return g.waitGpuFree(g.gpuBusyDir(), { now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (l) => console.error(l) }); },
    runOne: async (q, set) => {
      const r = await runOnce({ room: set.room, as: set.as, asName: set.asName, prompt: q.prompt, local, ...(q.until ? { until: q.until } : {}), ...(q.toolsFrom ? { toolsFrom: q.toolsFrom } : {}) }, d);
      return { recordDir: r.recordDir, files: r.files.map((f) => f.name) };
    },
    queryFirstRow: async (toolsFrom, sql, dir) => {
      const borrowed = borrowTools(d.loadRoomTools(toolsFrom), dir);
      const [name, def] = Object.entries(borrowed.servers)[0] ?? [];
      if (!name || !def) throw new Error(`部屋 ${toolsFrom} から読むだけの DB の道具を借りられません`);
      const { connectStdio } = await import('./toolBridge.mts');
      const { agentChildEnv } = await import('../lib/childEnv.mts');
      const client = await connectStdio(name, { command: String(def.command ?? ''), args: (def.args ?? []).map(String), env: { ...agentChildEnv(), ...((def.env ?? {}) as Record<string, string>) } });
      try {
        const res = await client.callTool({ name: 'execute_sql', arguments: { sql } });
        const text = (res.content ?? []).map((c) => (c as { text?: string }).text ?? '').join('');
        if (res.isError) throw new Error(`DB が断りました: ${text.slice(0, 200)}`);
        return ev.firstRowFromDbhub(text);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  };
  if (cmd === 'grade') {
    const dir = rest[0];
    if (!dir || rest.length > 1) { console.error('使い方: npm run lh -- grade <eval の置き場>'); return 2; }
    console.log((await ev.gradeEval(dir, deps)).md);
    return 0;
  }
  const a = ev.parseEvalArgs(rest);
  if ('error' in a) { console.error(`${a.error}\n使い方: npm run lh -- eval <問いのファイル> [--rounds N] [--label 名前] [--codex]`); return 2; }
  local = !a.codex;
  const set = parseQuestionSet(fs.readFileSync(a.file, 'utf8'));
  if ('error' in set) { console.error(set.error); return 2; }
  // ★ docs/18 §8 の 2: Codex で測るときは先に便の数を言う (本番と同じ枠)
  if (a.codex) console.log(`★ Codex で流します: ${set.questions.length} 問 × ${a.rounds} 回 = ${set.questions.length * a.rounds} 便 (本番と同じ枠)`);
  const dir = await ev.runEval(set, { rounds: a.rounds, label: a.label, backend: a.codex ? 'codex' : 'local' }, deps);
  console.log(fs.readFileSync(path.join(dir, 'grade.md'), 'utf8'));
  console.log(`置き場: ${dir}`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  // ★ 12-20 対話の CLI (docs/18 §5.4)。引数なしでも chat (lh.cmd は引数なしで呼ぶ)
  // ★ 12-21 lh --debug N (lh.cmd は引数を chat の後ろに渡す)
  if (cmd === undefined || cmd === 'chat' || cmd.startsWith('--debug')) {
    const { parseChatArgs } = await import('./chat.mts');
    const c = parseChatArgs(cmd === 'chat' || cmd === undefined ? rest : argv);
    if ('error' in c) { console.error(c.error); return 2; }
    return (await import('./chatReal.mts')).chatReal(c);
  }
  // ★ 12-22 問題の束を流して採点する (docs/18 §7.3 ②、evalRun.mts)
  if (cmd === 'eval' || cmd === 'grade') return evalMain(cmd, rest);
  if (cmd !== 'run') {
    console.error('使い方: npm run lh -- run --room <部屋の ID> --as <利用者の ID> [--as-name <表示名>] [--until <投稿 ID>] [--tools-from <部屋の ID>] [--stages | --no-assess | --local] [--no-apps] "依頼文"');
    return 2;
  }
  const a = parseRunArgs(rest);
  if ('error' in a) { console.error(a.error); return 2; }
  const r = await runOnce(a, await defaultDeps());
  for (const p of r.posts) console.log(p.kind === 'status' ? `[途中] ${p.status} ${p.message ?? ''}` : `[部屋に出るはずだったもの]\n${p.content}`);
  console.log(`\n記録: ${r.recordDir}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });
}
