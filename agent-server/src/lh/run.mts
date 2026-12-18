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
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAsRequester } from '../lib/requesterContext.mts';
import type { WebhookMessage } from '../types.mts';
import type { ProcessLightV2Args, LightV2ToolResult } from '../agents/lightV2.mts';
import { borrowTools } from './borrowTools.mts';
import { runStaged, type Ask, type StageLine, type StagedLimits } from './stages.mts';
import type { LocalRunResult } from './localRun.mts';

export interface RunArgs { room: string; as: string; asName: string; until?: string; toolsFrom?: string; stages?: boolean; noAssess?: boolean; local?: boolean; noApps?: boolean; prompt: string }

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
  fetchKey: (userId: string) => Promise<{ url: string }>;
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
  runLocal?: (a: { request: string; keyUrl: string; borrowed: Record<string, Record<string, unknown>>; dbKnowledge: boolean }) => Promise<LocalRunResult>;
  /** ① ④ のモデルの口 (道具なし)。--stages のときだけ使う */
  ask: (workingDirectory: string) => Ask;
  recordRoot: string;
  now: () => Date;
}

export async function runOnce(args: RunArgs, d: RunDeps): Promise<{ answer: string | null; recordDir: string; posts: Post[] }> {
  let key: { url: string };
  try {
    key = await d.fetchKey(args.as);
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
    local = await d.runLocal({ request: req.prompt, keyUrl: key.url, borrowed: (borrowed?.servers ?? {}) as Record<string, Record<string, unknown>>, dbKnowledge: req.knowledge && req.dbKnowledge });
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
  fs.writeFileSync(path.join(recordDir, 'meta.json'), JSON.stringify({
    room: args.room, as: args.as, asName: args.asName, ...(args.until ? { until: args.until } : {}),
    ...(borrowed ? { toolsFrom: { room: args.toolsFrom, borrowed: Object.keys(borrowed.servers), skipped: borrowed.skipped } } : {}),
    prompt: args.prompt, at: started.toISOString(), seconds,
    knowledge: req.knowledge, dbKnowledge: req.dbKnowledge, noWrite: true, ...(args.noApps ? { noApps: true } : {}), ...(args.noAssess ? { noAssess: true } : {}),
    ...(local ? { local: {
      model: local.model, stopped: local.loop.stopped, ...(local.loop.error ? { error: local.loop.error } : {}), refused: local.refused, shown: local.shown ?? [],
      maxPromptTokens: Math.max(0, ...local.loop.steps.map((s) => s.promptTokens)),
      truncatedSuspect: local.loop.steps.some((s) => s.truncatedSuspect),
      steps: local.loop.steps,
      ...(local.check ? { check: local.check } : {}),
      ...(local.added ? { added: local.added } : {}),
    } } : {}),
    ...(stageLines ? { stages: stageLines.map((l) => ({ stage: l.stage, ...(l.attempt ? { attempt: l.attempt } : {}), seconds: l.seconds, ok: l.ok })) } : {}),
    tools,
    posts,
  }, null, 2));
  return { answer, recordDir, posts };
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
    fetchKey: async (userId) => {
      const secret = process.env.LH_CLI_SECRET || '';
      if (secret.length < 16) throw new Error('LH_CLI_SECRET が設定されていません');
      const r = await fetch(`http://127.0.0.1:${config.PORT}/lh/requester-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-lh-secret': secret },
        body: JSON.stringify({ user_id: userId }),
      });
      if (!r.ok) throw new Error(`鍵の口が ${r.status} を返しました`);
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
    runLocal: async ({ request, keyUrl, borrowed, dbKnowledge }) => {
      const { makeOllamaPort } = await import('./modelPort.mts');
      const { bridgeFromClients, connectStdio, LOCAL_TEALUS_TOOLS, LOCAL_DBHUB_TOOLS } = await import('./toolBridge.mts');
      const { runLocalAnswer, localModel, localNumCtx } = await import('./localRun.mts');
      const { tealusMcpLaunch } = await import('../lib/tealusMcpLaunch.mts');
      const { agentChildEnv } = await import('../lib/childEnv.mts');
      const port = makeOllamaPort({ baseUrl: process.env.OLLAMA_URL || 'http://127.0.0.1:11434', model: localModel(), numCtx: localNumCtx(), keepAlive: '30m' });
      // ★ 12-18 A: 社内 DB の話なら organon の SQL の手引き (v2 と同じ条件・同じ文。ORGANON_INJECT が OFF なら空)。何を渡すかは表 (promptKnowledge の lhLocal) で決める
      const { loadOrganonPolysemeForPrompt } = await import('../lib/organonContext.mts');
      const { partsFor } = await import('../lib/promptKnowledge.mts');
      return runLocalAnswer({
        request,
        port,
        check: process.env.LH_LOCAL_CHECK === '1',   // ★ 12-18 確かめの試し (測るまで既定 OFF)
        wordNote: process.env.LH_LOCAL_WORDNOTE === '1',   // ★ 12-18 言葉の書き添えの試し (測るまで既定 OFF)
        inventory: process.env.LH_LOCAL_INVENTORY === '1',   // ★ 12-18 部屋の目録の試し (測るまで既定 OFF)
        calculator: process.env.LH_LOCAL_CALC === '1',   // ★ 12-18 計算の道具の試し (測るまで既定 OFF)
        dbInventory: process.env.LH_LOCAL_DBINVENTORY === '1',   // ★ 12-18 DB の表と列の一覧の試し (測るまで既定 OFF)
        ...(dbKnowledge && partsFor('lhLocal').includes('organon') ? { knowledge: loadOrganonPolysemeForPrompt() } : {}),
        openBridge: async () => {
          const opened: Array<{ client: Awaited<ReturnType<typeof connectStdio>>; allow: readonly string[] }> = [];
          try {
            // ★ tealusMcpToolEnv() (画像生成・PDF の vision の外の鍵) は渡さない = 外へ出る道を閉じる (fable A4)。TEALUS_FILE_ROOT も渡さない (send_file を出さない)
            if (!config.TEALUS_BOT_ID || !config.TEALUS_BOT_PASS) throw new Error('TEALUS_BOT_ID / TEALUS_BOT_PASS が無いので tealus の道具を起こせません');
            const launch = tealusMcpLaunch();
            opened.push({ client: await connectStdio('tealus', { ...launch, env: { ...agentChildEnv(), TEALUS_API_URL: keyUrl, TEALUS_USER_ID: config.TEALUS_BOT_ID ?? '', TEALUS_PASSWORD: config.TEALUS_BOT_PASS ?? '' } }), allow: LOCAL_TEALUS_TOOLS });
            for (const [name, def] of Object.entries(borrowed)) {
              const command = String(def.command ?? '');
              const dargs = Array.isArray(def.args) ? def.args.map(String) : [];
              const env = (def.env ?? {}) as Record<string, string>;
              opened.push({ client: await connectStdio(name, { command, args: dargs, env: { ...agentChildEnv(), ...env } }), allow: LOCAL_DBHUB_TOOLS });
            }
            // ★ 12-18: 検索で当たった投稿が少なければ全文を添える (LH_LOCAL_FULLTEXT=1 の試し、測るまで既定 OFF)
            return await bridgeFromClients(opened, { fullText: process.env.LH_LOCAL_FULLTEXT === '1' });
          } catch (err) {
            await Promise.allSettled(opened.map((o) => o.client.close()));
            throw err;
          }
        },
      });
    },
    recordRoot: path.join(os.homedir(), '.tealus', 'local-harness'),
    now: () => new Date(),
  };
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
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
