/**
 * LH 段階 0 (docs/18 §7 の 0) — CLI の run: 今の v2 を試験の部屋で 1 回流し、答えと記録を手元に残す。
 *
 *   cd agent-server && npm run lh -- run --room <部屋の ID> --as <利用者の ID> [--as-name <表示名>] [--until <投稿 ID>] "依頼文"
 *   --until: 直近をその投稿までにする (問題の束の材料が 1 つの試験の部屋に並ぶため、12-16)。★ AI が自分で get_messages を呼べば後の投稿も見える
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
import type { ProcessLightV2Args } from '../agents/lightV2.mts';

export interface RunArgs { room: string; as: string; asName: string; until?: string; prompt: string }

export function parseRunArgs(argv: string[]): RunArgs | { error: string } {
  let room = '', as = '', asName = '', until: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--room') room = argv[++i] ?? '';
    else if (a === '--as') as = argv[++i] ?? '';
    else if (a === '--as-name') asName = argv[++i] ?? '';
    else if (a === '--until') until = argv[++i] ?? '';
    else rest.push(a);
  }
  if (!room) return { error: '--room <部屋の ID> が要ります' };
  if (!as) return { error: '--as <利用者の ID> が要ります (頼んだ人に絞らないと走らせません)' };
  if (until === '') return { error: '--until <投稿 ID> の ID がありません' };
  const prompt = rest.join(' ').trim();
  if (!prompt) return { error: '依頼文が要ります' };
  return { room, as, asName: asName || '試験', ...(until ? { until } : {}), prompt };
}

type Post = { kind: 'status'; status: string; message?: string } | { kind: 'message'; content: string };

export interface RunDeps {
  fetchKey: (userId: string) => Promise<{ url: string }>;
  isRoomMember: (roomId: string, userId: string) => Promise<boolean>;
  workspacePathFor: (roomId: string) => string;
  assemble: (a: { roomId: string; message: WebhookMessage; userPrompt: string; workspacePath: string; recentUntil?: string }) => Promise<{ prompt: string; knowledge: boolean; dbKnowledge: boolean }>;
  processLight: (a: ProcessLightV2Args) => Promise<string | null>;
  warm: () => Promise<void>;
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

  const message: WebhookMessage = {
    id: `lh-run-${stamp}`,
    type: 'text',
    content: args.prompt,
    created_at: started.toISOString(),
    sender: { id: args.as, display_name: args.asName } as WebhookMessage['sender'],
  };
  const req = await d.assemble({ roomId: args.room, message, userPrompt: args.prompt, workspacePath, ...(args.until ? { recentUntil: args.until } : {}) });

  await d.warm();
  const posts: Post[] = [];
  const output = {
    pushStatus: async (_roomId: string, status: string, msg?: string) => { posts.push({ kind: 'status', status, ...(msg !== undefined ? { message: msg } : {}) }); },
    pushMessage: async (_roomId: string, content: string) => { posts.push({ kind: 'message', content }); },
  };
  const t0 = Date.now();
  const answer = await runAsRequester(args.as, () => d.processLight({
    roomId: args.room,
    prompt: req.prompt,
    workspacePath,
    knowledge: req.knowledge,
    dbKnowledge: req.dbKnowledge,
    suppressAutoPost: false,   // ★ 答えも出口へ (部屋には出ない)
    output,
    noWrite: true,
    rolloutDir: recordDir,
    tealusApiUrl: key.url,
  }));
  const seconds = Math.round((Date.now() - t0) / 100) / 10;

  fs.writeFileSync(path.join(recordDir, 'request.md'), req.prompt);
  fs.writeFileSync(path.join(recordDir, 'answer.md'), answer ?? '');
  fs.writeFileSync(path.join(recordDir, 'meta.json'), JSON.stringify({
    room: args.room, as: args.as, asName: args.asName, ...(args.until ? { until: args.until } : {}), prompt: args.prompt, at: started.toISOString(), seconds,
    knowledge: req.knowledge, dbKnowledge: req.dbKnowledge, noWrite: true, posts,
  }, null, 2));
  return { answer, recordDir, posts };
}

/** 本物の部品をつないだ依存 (重い部品は走らせるときだけ読む) */
export async function defaultDeps(): Promise<RunDeps> {
  const config = await import('../config.mts');
  const botApi = await import('../lib/botApi.mts');
  const { assembleLightRequest } = await import('../webhook/dispatcher.mts');
  const { processLightV2 } = await import('../agents/lightV2.mts');
  const { warmTealusMcpLaunch } = await import('../lib/tealusMcpLaunch.mts');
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
    recordRoot: path.join(os.homedir(), '.tealus', 'local-harness'),
    now: () => new Date(),
  };
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd !== 'run') {
    console.error('使い方: npm run lh -- run --room <部屋の ID> --as <利用者の ID> [--as-name <表示名>] [--until <投稿 ID>] "依頼文"');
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
