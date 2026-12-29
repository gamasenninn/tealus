/**
 * ★ 12-18 LH (docs/18 §7.3 ①): 手元の AI で答える口を、CLI と本番の差し替え口の両方から使える形にする。
 *
 * - runLocalReal: 本物の部品 (Ollama の口・tealus の道具・部屋の読むだけの dbhub) をつないで runLocalAnswer を呼ぶ。
 *   CLI (`lh run --local`) はこれを直に呼ぶ。本番は processLightLH から呼ぶ
 * - processLightLH: 差し替え口 (lightBackendLoader の 'lh') の形。出口の決まりは v2 と同じ
 *   (4,000 字で分ける・答えが空なら「応答が取得できませんでした」・途中表示は最後に空へ・委譲は部屋に出さず失敗は投げる)
 *
 * ★ 守り (§4.9):
 *   - 手元の AI が落ちても外 (Codex) に落とさず断る
 *   - 頼んだ人が分からないときは走らせない (tealusApiUrlForCurrentRequester は頼んだ人がいないと全権の口に落ちるため、使わない)
 *   - 道具は読むだけ (tealus は LOCAL_TEALUS_TOOLS、部屋の道具は dbhub を読むだけにした物だけ)。外の AI へ出る道具の鍵は渡さない
 * ★ 届くまでは本番で ON にしない (AGENT_LIGHT_BACKEND の既定は v2 のまま)。試すのは試験の部屋だけ
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { LocalRunResult } from './localRun.mts';
import { splitMessage } from '../lib/splitMessage.mts';
import { logger } from '../lib/logger.mts';
import { assertGpuFree, gpuBusyDir, GpuBusyError, guardPort } from './gpuBusy.mts';
import type { LightBackendArgs } from '../agents/lightBackendLoader.mts';
import * as lightRegistry from '../agents/lightRegistry.mts';
import { LhCancelledError, throwIfCancelled } from './cancel.mts';

export interface RunLocalArgs { request: string; keyUrl: string; borrowed: Record<string, Record<string, unknown>>; dbKnowledge: boolean; /** ★ 12-20 対話の CLI: 道具を呼ぶ前に知らせる */ onToolCall?: (name: string, args: Record<string, unknown>) => void; /** ★ 12-20 対話の CLI: 起動のあいだ使い続ける置き場 (作るのも消すのも呼んだ側、docs/18 §5.4) */ workspace?: import('./shellBox.mts').Workspace;
  /** ★ 12-20 スキル (docs/18 §4.10): 部屋の ID・作業場所・人が書いた問い。どれも引数で受ける (依頼の文から拾わない)。questions が無ければスキルは使わない */
  roomId?: string; workspacePath?: string; questions?: string[];
  /** ★ 12-21 対話の CLI の /debug: ループの途中の知らせ */ onEvent?: (e: import('./localLoop.mts').LoopEvent) => void;
  /** ★ 12-21 対話の CLI の /think: この依頼だけ考えを入れて聞く (LH_LOCAL_THINK より優先。undefined なら env のまま) */ think?: boolean;
  /** ★ 12-30 言葉の表が要る依頼か (v2 の knowledge。語彙を読む条件、docs/18 §4.11)。undefined は false */ knowledge?: boolean;
  /** ★ 12-30 止めるボタンの合図 (docs/18 §4.7)。立ったら LhCancelledError で抜け、答えもファイルも返さない */ signal?: AbortSignal }

/** ★ 12-21 /think: この依頼だけ LH_LOCAL_THINK を上書きした env (undefined ならそのまま。元の env は変えない) */
export function envWithThink(env: NodeJS.ProcessEnv, think: boolean | undefined): NodeJS.ProcessEnv {
  return think === undefined ? env : { ...env, LH_LOCAL_THINK: think ? '1' : '0' };
}

/** 本物の部品をつないで手元の AI に答えさせる (重い部品は呼ぶときだけ読む) */
export async function runLocalReal({ request, keyUrl, borrowed, dbKnowledge, knowledge, onToolCall, onEvent, think, workspace, roomId, workspacePath, questions, signal }: RunLocalArgs, env: NodeJS.ProcessEnv = process.env): Promise<LocalRunResult> {
  // ★ 12-23 GPU の札 (docs/18 §6.12): Whisper が GPU を使っている間は始めない (待たせずに断る。lh eval は呼ぶ前に待つ)
  assertGpuFree(gpuBusyDir(env), new Date(), (w) => logger.warn(w));
  const config = await import('../config.mts');
  const { portFromEnv } = await import('./modelPort.mts');
  const { bridgeFromClients, connectStdio, LOCAL_TEALUS_TOOLS, LOCAL_DBHUB_TOOLS } = await import('./toolBridge.mts');
  const { runLocalAnswer, modelChoice, imageRedo, localNumCtx, askOrAll } = await import('./localRun.mts');
  const { modelGate } = await import('./modelGate.mts');
  const { tealusMcpLaunch } = await import('../lib/tealusMcpLaunch.mts');
  const { agentChildEnv } = await import('../lib/childEnv.mts');
  // ★ 12-18 夜: OpenAI 互換の口を足した。★ 12-19 既定は手元の llama.cpp (127.0.0.1:8090)、LH_LOCAL_API=ollama で Ollama
  // ★ 12-23 文字は Glimmer・画像の便だけ Gemma (docs/18 §6.11)。便の最初に 1 回だけ決め、途中では替えない
  //   画像のモデルがあるときは、違うモデルの便どうしを門で並ばせる (router の段ごとの入れ替えを避ける、modelGate.mts)
  //   「画像」の言葉が無いのに画像が出てきた便は、便ごと画像のモデルでやり直す (imageRedo)
  const twoModels = !!env.LH_LOCAL_VISION_MODEL?.trim();
  let choice = modelChoice(request, env);
  let lastBridge = null as { hiddenImages?: number } | null;   // 閉じた道具のつなぎ (見えない画像の数を読む)
  // ★ 12-18 A: 社内 DB の話なら organon の SQL の手引き (v2 と同じ条件・同じ文。ORGANON_INJECT が OFF なら空)。何を渡すかは表 (promptKnowledge の lhLocal) で決める
  const { loadOrganonPolysemeForPrompt } = await import('../lib/organonContext.mts');
  // ★ 12-30 部屋の指示・記憶・語彙 (docs/18 §4.11、LH_LOCAL_ROOM_KNOWLEDGE=1 のときだけ。既定 OFF は organon だけで今までどおり)。
  //   何を読むかは表 (partsFor の lhLocal / lhLocalRoom) に聞き、並びと上限は roomKnowledge.mts。渡す先は依頼と同じ手元のモデルの口だけ
  const { lhKnowledge } = await import('./roomKnowledge.mts');
  const { readRoomConfig } = await import('../lib/roomConfigPaths.mts');
  const { loadMemoryForPrompt } = await import('../memory/fileMemory.mts');
  const { loadVocabForPrompt } = await import('../lib/vocabContext.mts');
  const lk = lhKnowledge({
    env, ...(workspacePath ? { workspacePath } : {}), knowledge: knowledge === true, dbKnowledge,
    load: { roomPrompt: (ws) => readRoomConfig(ws, 'light_prompt.md'), memory: (ws) => loadMemoryForPrompt(ws), organon: () => loadOrganonPolysemeForPrompt(), vocab: () => loadVocabForPrompt() },
    warn: (m) => logger.warn(m),
  });
  if (lk.route === 'lhLocalRoom') logger.info(`[LH] 部屋の知識: ${lk.parts.map((p) => `${p.name}=${p.chars}字${p.cut ? '(切った)' : ''}`).join(' ') || 'なし'}`);
  // ★ 12-19 シェルの箱 (docs/18 §4.8、LH_LOCAL_SHELL=1 のときだけ)。依頼ごとに置き場 (メモリの volume・200MB) を最初の run_python で作り、終わったらファイルを取り出して消す
  const box = env.LH_LOCAL_SHELL === '1' ? await import('./shellBox.mts') : null;
  const ws = box ? (workspace ?? box.newWorkspace()) : null;
  const state: import('./shellBox.mts').ShellState = { ran: 0, removeFailed: false };
  // ★ 12-20 スキル (docs/18 §4.10、LH_LOCAL_SKILLS=1 のときだけ。測るまで既定 OFF)。読むのは依頼のたび
  const sk = env.LH_LOCAL_SKILLS === '1' && questions?.length ? await import('./skills.mts') : null;
  const skillSet = sk ? sk.loadSkills({ ...(roomId ? { roomId } : {}), ...(workspacePath ? { workspacePath } : {}) }) : null;
  const picked = sk && skillSet ? sk.chooseSkills(skillSet, questions ?? []) : null;
  const skills = sk && skillSet && picked ? { used: sk.skillRecords(picked.chosen), dropped: picked.dropped, broken: skillSet.broken } : undefined;
  for (const b of skillSet?.broken ?? []) logger.warn(`[LH] 使えないスキル ${b.scope}:${b.name}: ${b.reason}`);
  try {
    const answerWith = async (c: { model: string; vision: boolean }): Promise<LocalRunResult> => {
    // ★ 監査 44 周目: モデルを呼ぶ直前ごとにも札を見る (札の後に載せ直さない、docs/18 §6.12 の 5)
    const port = guardPort(portFromEnv(envWithThink(env, think), { model: c.model, numCtx: localNumCtx(env) }), () => assertGpuFree(gpuBusyDir(env), new Date()));
    const release = twoModels ? await modelGate.acquire(c.model) : () => {};
    try {
    return await runLocalAnswer({
      request,
      ...(sk && picked?.chosen.length ? { skills: { block: sk.skillsBlock(picked.chosen), names: picked.chosen.map((c) => c.skill.name) } } : {}),
      // ★ 12-20 段階 1 の測り (docs/18 §4.10): 道具の説明の文 (PDF の字・式) を外す形 (LH_SKILLS_NO_SPEC_HINTS=1)
      ...(env.LH_SKILLS_NO_SPEC_HINTS === '1' ? { specHints: false } : {}),
      port,
      ...(onToolCall ? { onToolCall } : {}),
      ...(onEvent ? { onEvent } : {}),
      check: env.LH_LOCAL_CHECK === '1',   // ★ 12-18 確かめの試し (測るまで既定 OFF)
      wordNote: env.LH_LOCAL_WORDNOTE === '1',   // ★ 12-18 言葉の書き添えの試し (測るまで既定 OFF)
      inventory: env.LH_LOCAL_INVENTORY === '1',
      roomNames: env.LH_LOCAL_ROOMNAMES === '1',   // ★ 12-19 依頼に出てくる部屋の名前を書き添える
      vision: c.vision,   // ★ 12-19 目 (LH_LOCAL_VISION)。★ 12-23 LH_LOCAL_VISION_MODEL があれば画像の便だけ (modelChoice)   // ★ 12-18 部屋の目録の試し (測るまで既定 OFF)
      calculator: env.LH_LOCAL_CALC === '1',   // ★ 12-18 計算の道具の試し (測るまで既定 OFF)
      dbInventory: env.LH_LOCAL_DBINVENTORY === '1',   // ★ 12-18 DB の表と列の一覧の試し (測るまで既定 OFF)
      ...(lk.text ? { knowledge: lk.text } : {}),
      ...(signal ? { signal } : {}),
      // ★ 12-20 案 A: keyUrl を渡すと部屋の添付を /work に置く道具が付く (頼んだ人の鍵の中継で取る)
      ...(box && ws ? { shell: { ws, state, keyUrl, ...(signal ? { signal } : {}), log: (e) => { try { box.appendShellLog(e); } catch (err) { logger.warn(`[LH] シェルの記録を書けません: ${err instanceof Error ? err.message : String(err)}`); } } } } : {}),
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
            const denv = (def.env ?? {}) as Record<string, string>;
            opened.push({ client: await connectStdio(name, { command, args: dargs, env: { ...agentChildEnv(), ...denv } }), allow: LOCAL_DBHUB_TOOLS });
          }
          // ★ 12-18: 検索で当たった投稿が少なければ全文を添える (LH_LOCAL_FULLTEXT=1 の試し、測るまで既定 OFF)
          const bridge = await bridgeFromClients(opened, { fullText: env.LH_LOCAL_FULLTEXT === '1', vision: c.vision });
          lastBridge = bridge;
          return bridge;
        } catch (err) {
          await Promise.allSettled(opened.map((o) => o.client.close()));
          throw err;
        }
      },
    });
    } finally { release(); }
    };
    let r0 = await answerWith(choice);
    throwIfCancelled(signal);   // ★ 12-30 止められた便はやり直さず、ファイルも取り出さない
    const hiddenImages = lastBridge?.hiddenImages ?? 0;
    const redo = imageRedo(choice, hiddenImages, state.ran > 0, env);
    if (redo) {
      logger.info(`[LH] 文字のモデル (${choice.model}) で見えない画像が ${hiddenImages} 枚あったので、${redo.model} でやり直します`);
      choice = redo;
      r0 = { ...(await answerWith(redo)), imageRedo: true };
      throwIfCancelled(signal);
    }
    r0 = { ...r0, vision: choice.vision };
    const r = { ...r0, ...(skills ? { skills } : {}), ...(env.LH_SKILLS_NO_SPEC_HINTS === '1' ? { specHints: false as const } : {}) };
    // ★ 監査 1 周目: 箱を 1 回も動かしていない便には何もしない (ふつうの問いの答えに「出来ていません」を付けない)
    if (!box || !ws || state.ran === 0) return r;
    // ★ 箱を止められなかった便のファイルは出さない (まだ書いている途中かもしれない)
    if (state.removeFailed) return { ...r, files: [], skippedFiles: ['(箱を止められなかったので、ファイルは出しません)'] };
    const out = await box.copyOutputs(ws);
    if (workspace) box.rememberOutputs(ws, out.files);   // ★ 12-20 次の問いで、変えていないファイルを出し直さない
    // ★ 12-19 答えに出てくるのに出来ていないファイルは、ハーネスが一言そえる (CLI の試しで「…_fixed.xlsx を作り直しました」と書いたが無かった)
    // ★ 監査 4 周目: 前の問いで出した (変えていないので出し直さなかった) 物も「在る」に数える
    const made = [...out.files.map((f) => f.name), ...(out.kept ?? []), ...out.skipped.map((s) => s.replace(/ \(.*\)$/, ''))];
    const answer = r.answer ? r.answer + box.missingFilesNote(box.claimedButMissing(r.answer, made, box.wantedKinds(askOrAll(request)), askOrAll(request)), out.files.map((f) => f.name)) : r.answer;
    return { ...r, answer, files: out.files, skippedFiles: out.skipped };
  } finally {
    // ★ 12-30 止めるボタンで走っている run_python を待たずに抜けたときは、台本の箱が止まり終わる (名前で止めてある) のを待ってから片づける
    if (state.running) await state.running;
    // ★ 監査 3 周目: 箱を止められなかった便は、まだ走っている箱が置き場を使っているので今は消さない (番の箱は 30 分で自分で終わり、起動時の掃除が消す)
    if (box && ws && state.removeFailed) {
      logger.warn(`[LH] 箱を止められなかったので依頼の置き場を残します (起動時の掃除で消す): ${ws.volume}`);
      ws.broken = true;   // ★ 12-20 対話の CLI: この置き場ではもう箱を動かさない
    } else if (box && ws && !workspace) {
      try {
        if (!(await box.closeWorkspace(ws))) logger.warn(`[LH] 依頼の置き場を消せません (30 分たった後の起動の掃除でもう一度試す): ${ws.volume}`);
      } catch (err) { logger.warn(`[LH] 依頼のフォルダを消せません (30 分たった後の起動の掃除でもう一度試す): ${err instanceof Error ? err.message : String(err)}`); }
    }
  }
}

/** ★ 12-19 箱で出来たファイルの種類 (名前の終わりから)。知らない物は octet-stream */
const MIME: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml',
  pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', json: 'application/json',
};
export function mimeFor(name: string): string {
  return MIME[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
}

export const LH_UNAVAILABLE_MESSAGE = 'いま手元の AI (ローカル) が使えないので、答えられませんでした。この部屋の中身は外の AI には渡していません。少し待ってからもう一度頼んでください。';
const NO_ANSWER_MESSAGE = '応答が取得できませんでした。再度お試しください。';

export interface LhOutput {
  pushStatus: (roomId: string, status: string, msg?: string) => Promise<unknown>;
  pushMessage: (roomId: string, content: string) => Promise<unknown>;
  /** ★ 12-19 シェルの箱で出来たファイルを部屋に出す */
  pushFile?: (roomId: string, buffer: Buffer, filename: string, mimeType: string) => Promise<unknown>;
}

export interface LhBackendDeps {
  /** 頼んだ人 (requesterContext の currentRequester) */
  requester: () => string | null;
  /** 頼んだ人の「その人の見える物だけ」の鍵の URL (/tealus-scoped) */
  keyUrlFor: (requesterId: string) => string;
  /** 部屋に足してある道具のうち、読むだけにできる物 (dbhub) */
  roomTools: (workspacePath: string | undefined, roomId: string) => Record<string, Record<string, unknown>>;
  runLocal: (a: RunLocalArgs) => Promise<LocalRunResult>;
}

/** 本物の依存 (呼ぶときだけ読む) */
async function realDeps(): Promise<LhBackendDeps> {
  const config = await import('../config.mts');
  const { currentRequester, issueScopedToken } = await import('../lib/requesterContext.mts');
  const { loadRoomMcpServers } = await import('../lib/roomMcpConfig.mts');
  const { borrowTools } = await import('./borrowTools.mts');
  return {
    requester: currentRequester,
    // ★ 12-18 手元の AI の鍵 (localRun)。本体は「外に出さない」部屋もこの鍵には見せる (docs/18 §4.9)
    keyUrlFor: (id) => `http://127.0.0.1:${config.PORT}/tealus-scoped/${issueScopedToken(id, { localRun: true })}`,
    roomTools: (workspacePath, roomId) => {
      if (!workspacePath) return {};
      const dir = path.join(os.homedir(), '.tealus', 'local-harness', 'prod', roomId.slice(0, 8));
      fs.mkdirSync(dir, { recursive: true });
      return borrowTools(loadRoomMcpServers<Record<string, unknown>>(workspacePath, { tag: 'LH' }), dir).servers as Record<string, Record<string, unknown>>;
    },
    runLocal: (a) => runLocalReal(a),
  };
}

/** 差し替え口 'lh' の形 (LightBackendArgs + 出口) */
export async function processLightLH(args: LightBackendArgs & { output?: LhOutput }, deps?: LhBackendDeps): Promise<string | null> {
  const { roomId, prompt, workspacePath, suppressAutoPost = false, knowledge = true, dbKnowledge = true, question } = args;
  let out: LhOutput;
  if (args.output) out = args.output;
  else {
    const botApi = await import('../lib/botApi.mts');
    out = { pushStatus: botApi.pushStatus, pushMessage: botApi.pushMessage, pushFile: (r, b, n, m) => botApi.pushFile(r, b, n, m) };
  }
  // (登録は thinking を出す前。その間の止めるも効くように、v2 と同じ順)
  const stop = new AbortController();
  lightRegistry.register(roomId, { controller: stop });
  await out.pushStatus(roomId, 'thinking').catch(() => {});
  // ★ 12-30 止めるボタン (docs/18 §4.7、#701 の 5): 合図つき・作業場所のパスなしで登録する (Windows だけのプロセスの掃除は使わない)。
  //   止められた便は答えもファイルも失敗の知らせも出さない (「⏹ 応答を中断しました。」は /agent/cancel が出す。v2 と同じ)
  try {
    const d = deps ?? await realDeps();
    const requesterId = d.requester();
    if (!requesterId) throw new Error('頼んだ人が分からないので走らせません');
    // ★ 12-20 スキル: 部屋の ID・作業場所・素の問いは引数で渡す (依頼の文から拾わない、docs/18 §4.10)
    const r = await d.runLocal({ request: prompt, keyUrl: d.keyUrlFor(requesterId), borrowed: d.roomTools(workspacePath, roomId), dbKnowledge: knowledge && dbKnowledge, knowledge, roomId, ...(workspacePath ? { workspacePath } : {}), ...(question ? { questions: [question] } : {}), signal: stop.signal });
    if (stop.signal.aborted) {
      logger.info(`[LH] room=${roomId} cancelled: 答えを捨てる (${r.answer?.length ?? 0} chars, files=${r.files?.length ?? 0})`);
      return null;
    }
    const answer = r.answer?.trim() ? r.answer : null;
    logger.info(`[LH] room=${roomId} model=${r.model}${r.vision ? "(目)" : ""}${r.imageRedo ? "(画像でやり直し)" : ""} stopped=${r.loop.stopped} answer=${answer?.length ?? 0} chars first=${r.loop.steps[0] ? Math.round(r.loop.steps[0].seconds) + "s" : "-"} skills=${r.skills?.used.map((u) => u.name).join(",") || "なし"}${r.loop.error ? ` error=${r.loop.error.slice(0, 120)}` : ""}`);   // ★ 12-20 本番でスキルが選ばれたかを記録から見る ★ 12-21 first= は最初の 1 回の秒数 (時間切れ 180 秒で足りているかを見る、監査 13 周目の任意 3)
    // ★ 委譲 (部屋に出さない) ではファイルも出さない。答えにはそう書き添える (監査 1 周目の任意 5)
    if (suppressAutoPost) return answer && r.files?.length ? `${answer}\n\n(作ったファイル ${r.files.map((f) => f.name).join('、')} は部屋に出していません)` : answer;
    if (!answer) await out.pushMessage(roomId, NO_ANSWER_MESSAGE);
    else for (const chunk of answer.length > 4000 ? splitMessage(answer, 4000) : [answer]) await out.pushMessage(roomId, chunk);
    // ★ 監査 1 周目: 答えが空でも、出来たファイルは出す (黙って捨てない)
    // ★ 12-19 シェルの箱で出来たファイルを答えの後に出す。出せなかった物は一言そえる (黙って落とさない)
    const failed = [...(r.skippedFiles ?? [])];
    for (const f of r.files ?? []) {
      try {
        if (!out.pushFile) throw new Error('ファイルを出す口がありません');
        await out.pushFile(roomId, f.data, f.name, mimeFor(f.name));
      } catch (err) {
        logger.warn(`[LH] room=${roomId} ファイルを出せません ${f.name}: ${err instanceof Error ? err.message : String(err)}`);
        failed.unshift(f.name);
      }
    }
    if (failed.length) await out.pushMessage(roomId, `出せなかったファイル: ${failed.join('、')}`);
    return answer;
  } catch (err) {
    if (stop.signal.aborted || err instanceof LhCancelledError) {
      logger.info(`[LH] room=${roomId} cancelled: 止めるボタンで止めた`);
      return null;
    }
    logger.error(`[LH] room=${roomId} failed: ${err instanceof Error ? err.message : String(err)}`);
    if (suppressAutoPost) throw err;
    // ★ 12-23 GPU の札で断ったときは、そのわけを部屋に出す (docs/18 §6.12)
    await out.pushMessage(roomId, err instanceof GpuBusyError ? err.message : LH_UNAVAILABLE_MESSAGE).catch(() => {});
    return null;
  } finally {
    lightRegistry.unregister(roomId, stop);
    await out.pushStatus(roomId, 'idle').catch(() => {});
  }
}
