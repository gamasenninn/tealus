/**
 * 対話の CLI (chat.mts) に本物の部品をつなぐ (docs/18 §5.4)。
 * ★ 回の途中の Ctrl+C は「終わるまで待つ」(箱を片づけるため)。もう一度押すと強制で終わる
 * ★ 出力の置き場は lh.cmd が渡す LH_CWD (コマンドを打ったフォルダ)。無ければ今のフォルダ
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { chatMain, type ChatDeps } from './chat.mts';
import {
  browserLogin, whoami, listMyRooms, loadCliState, saveCliState, openBrowser, CLI_STATE_DIR, type FetchFn,
} from './cliAuth.mts';
import { restrictDir, type Workspace } from './shellBox.mts';
import { runOnce, defaultDeps } from './run.mts';
import * as skillsMod from './skills.mts';

export async function chatReal(): Promise<number> {
  const config = await import('../config.mts');
  const botApi = await import('../lib/botApi.mts');
  const deps = await defaultDeps();
  const fetchFn = globalThis.fetch as unknown as FetchFn;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  let closed = false;
  rl.on('close', () => { closed = true; });
  let busy = false;
  let interrupts = 0;
  // ★ 12-20 小野さん「A」(docs/18 §5.4): シェルの箱の置き場を起動のあいだ使い続ける (LH_LOCAL_SHELL=1 のときだけ)
  const shell = process.env.LH_LOCAL_SHELL === '1' ? await import('./shellBox.mts') : null;
  const session = shell ? sessionBox(shell) : null;
  const box = session?.box;
  const closeBox = async () => { await session?.box.reset(); };
  const currentWs = () => session?.current() ?? null;
  rl.on('SIGINT', () => {
    // ★ 監査 1 周目 任意: 回の外 (ログイン待ちを含む) は箱が動いていないので、すぐ終わる (5 分の待ち受けで止まって見えない)
    // ★ 12-20: 置き場が開いていれば消してから (15 秒まで待つ)
    if (!busy) {
      process.stdout.write('\n');
      const t = setTimeout(() => process.exit(130), 15_000);
      void closeBox().finally(() => { clearTimeout(t); process.exit(130); });
      return;
    }
    interrupts++;
    if (interrupts >= 2) { process.stdout.write('\n強制で終わります (箱が残ったら、次の起動の掃除で消えます)\n'); process.exit(130); }
    process.stdout.write('\nこの回が終わるまで待ちます (箱を片づけるため)。もう一度 Ctrl+C で強制で終わります\n');
  });
  const ask = (prompt: string) => new Promise<string | null>((resolve) => {
    if (closed) { resolve(null); return; }
    const onClose = () => resolve(null);
    rl.once('close', onClose);
    rl.question(prompt, (a) => { rl.off('close', onClose); resolve(a); });
  });

  const d: ChatDeps = {
    say: (line) => { process.stdout.write(`${line}\n`); },
    ask,
    defaultServer: config.TEALUS_API_URL,
    load: () => loadCliState(),
    save: (st) => saveCliState(st, restrictDir),
    clear: () => { fs.rmSync(CLI_STATE_DIR, { recursive: true, force: true }); },
    login: (server) => browserLogin(server, { fetch: fetchFn, open: openBrowser, say: (l) => process.stdout.write(`${l}\n`) }),
    whoami: (server, token) => whoami(server, token, fetchFn),
    rooms: (server, token) => listMyRooms(server, token, fetchFn),
    run: async ({ room, user, token, prompt, onTool, questions }) => {
      const r = await runOnce({ room: room.id, as: user.id, asName: user.display_name, local: true, prompt, userToken: token }, deps, { onToolCall: (name) => onTool(name), questions, ...(currentWs() ? { workspace: currentWs()! } : {}) });
      return { answer: r.answer, files: r.files, skippedFiles: r.skippedFiles, recordDir: r.recordDir, ...(r.skills ? { skills: { used: r.skills.used.map((u) => ({ name: u.name, scope: u.scope, hits: u.hits })), dropped: r.skills.dropped } } : {}) };
    },
    // ★ 12-20 /skills (docs/18 §4.10): 読むのは打つたび
    listSkills: (room) => {
      const l = skillsMod.loadSkills({ roomId: room.id, workspacePath: deps.workspacePathFor(room.id) });
      return { enabled: process.env.LH_LOCAL_SKILLS === '1', broken: l.broken, skills: l.skills.map((s) => ({ name: s.name, scope: s.scope, description: s.description, mtime: s.mtime, hasQuestions: s.hasQuestions, when: s.when })) };
    },
    isMember: (room, user) => botApi.isRoomMember(room.id, user.id),
    postMessage: async (room, text) => { await botApi.pushMessage(room.id, text); },
    postFile: async (room, f) => {
      const { mimeFor } = await import('./localBackend.mts');
      await botApi.pushFile(room.id, f.data, f.name, mimeFor(f.name));
    },
    outDir: process.env.LH_CWD || process.cwd(),
    writeFile: (file, data) => fs.writeFileSync(file, data, { flag: 'wx' }),
    setBusy: (b) => { busy = b; if (!b) interrupts = 0; },
    ...(box ? { box } : {}),
  };
  try {
    return await chatMain(d);
  } finally {
    rl.close();
  }
}

type ShellParts = Pick<typeof import('./shellBox.mts'), 'newWorkspace' | 'keepWorkspace' | 'closeWorkspace'>;
/**
 * ★ 12-20 小野さん「A」(docs/18 §5.4): 対話の CLI の箱の置き場を、起動のあいだ使い続ける。
 * ★ 監査 4 周目: 偽の部品で lost・broken を試せるよう外に出した
 */
export function sessionBox(shell: ShellParts): { box: NonNullable<ChatDeps['box']>; current: () => Workspace | null } {
  let ws: Workspace | null = null;
  const reset = async () => {
    const w = ws;
    ws = null;
    // 箱を止められなかった置き場は消さない (まだ書いている箱がいるかもしれない。番の箱は 30 分で終わり、起動時の掃除が消す)
    if (!w || w.broken) return;
    try { await shell.closeWorkspace(w); } catch { /* 番の箱は 30 分で終わり、起動時の掃除が消す */ }
  };
  return {
    current: () => ws,
    box: {
      begin: async () => {
        if (!ws) { ws = shell.newWorkspace(); return null; }
        // ★ 監査 4 周目 任意: 箱を止められなかった置き場は延ばさずに手放し、新しい置き場で続ける
        if (ws.broken) { await reset(); ws = shell.newWorkspace(); return '(前の問いで箱を止められなかったので、新しい箱 (/work) で始めます。前に作ったファイルは、このフォルダにあります)'; }
        if ((await shell.keepWorkspace(ws)) !== 'lost') return null;
        await reset();
        ws = shell.newWorkspace();
        return '(しばらく使わなかったので、箱の中 (/work) は空に戻りました。前に作ったファイルは、このフォルダにあります)';
      },
      reset,
    },
  };
}
