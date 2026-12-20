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
import { restrictDir } from './shellBox.mts';
import { runOnce, defaultDeps } from './run.mts';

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
  rl.on('SIGINT', () => {
    // ★ 監査 1 周目 任意: 回の外 (ログイン待ちを含む) は箱が無いので、すぐ終わる (5 分の待ち受けで止まって見えない)
    if (!busy) { process.stdout.write('\n'); process.exit(130); }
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
    run: async ({ room, user, token, prompt, onTool }) => {
      const r = await runOnce({ room: room.id, as: user.id, asName: user.display_name, local: true, prompt, userToken: token }, deps, { onToolCall: (name) => onTool(name) });
      return { answer: r.answer, files: r.files, skippedFiles: r.skippedFiles, recordDir: r.recordDir };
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
  };
  try {
    return await chatMain(d);
  } finally {
    rl.close();
  }
}
