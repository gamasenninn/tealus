/**
 * ★ 12-20 LH 案 A (docs/18 §4.8、小野さん「作ってよいです」): 部屋の添付を箱の /work に置く道具。
 * - list_room_files: 本体の GET /api/bot/rooms/:id/files (頼んだ人の鍵の中継) で部屋の添付を探す
 * - put_file_in_work: GET /api/bot/messages/:id/media?index=N で中身を取り、番の箱の中で /work に書く (この PC のフォルダを通さない)
 * - 置いたまま変えていないファイルは部屋に出し直さない (copyOutputs)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withRoomFiles, ROOM_FILES_MAX, PUT_SCRIPT, replyTargetId } from '../../src/lh/roomFiles.mts';
import { copyOutputs, type DockerRunner, type ExecResult, type Workspace } from '../../src/lh/shellBox.mts';
import type { Bridge } from '../../src/lh/toolBridge.mts';

const OK: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false };
type Call = { args: string[]; input?: string };
const ROOM = '11111111-1111-4111-8111-111111111111';
const MSG = '22222222-2222-4222-8222-222222222222';

function base(): Bridge {
  return { specs: [], refused: [], async call(n) { return `橋: ${n}`; }, async close() {} };
}
function fakeDocker(): DockerRunner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async exec(args, opts) {
      calls.push({ args, input: opts?.input });
      if (args[0] === 'exec') return { ...OK, stdout: `${Buffer.from(opts?.input ?? '', 'base64').length}\n` };
      return OK;
    },
  };
}
function ws(): Workspace {
  return { id: 'x', volume: 'lh-work-1-x', holder: 'lh-box-1-x-hold', dir: fs.mkdtempSync(path.join(os.tmpdir(), 'lhrf-')), opened: true };
}
type Got = { url: string };
function fakeFetch(routes: Record<string, unknown>, got: Got[] = []): (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  return async (url) => {
    got.push({ url });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return { ok: false, status: 404, json: async () => ({ error: 'なし' }) };
    const v = routes[key] as { status?: number } & Record<string, unknown>;
    return { ok: (v.status ?? 200) < 400, status: v.status ?? 200, json: async () => v };
  };
}
const xlsx = (data: Buffer, extra: Record<string, unknown> = {}) => ({ file_name: '売上.xlsx', mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', file_size: data.length, data_base64: data.toString('base64'), ...extra });

describe('withRoomFiles', () => {
  it('道具 2 つを足す (ほかの道具は橋へ流す)', async () => {
    const b = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: fakeDocker(), fetchJson: fakeFetch({}) });
    expect(b.specs.map((s) => s.function.name)).toEqual(['list_room_files', 'put_file_in_work']);
    expect(await b.call('get_messages', {})).toBe('橋: get_messages');
  });

  it('list_room_files: 頼んだ人の鍵の中継で部屋の添付を引き、投稿 ID と番号つきで並べる。返信先には印', async () => {
    const got: Got[] = [];
    const f = fakeFetch({ [`/api/bot/rooms/${ROOM}/files`]: { files: [
      { message_id: MSG, index: 1, file_name: '見積.pdf', mime_type: 'application/pdf', file_size: 2048, created_at: '2026-12-19T01:00:00.000Z', sender_display_name: '小野' },
    ], has_more: false } }, got);
    const b = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k/tealus-scoped/T', roomId: ROOM, ws: ws(), docker: fakeDocker(), fetchJson: f, replyTo: MSG });
    const out = await b.call('list_room_files', { category: 'document' });
    expect(got[0].url).toBe(`http://k/tealus-scoped/T/api/bot/rooms/${ROOM}/files?limit=30&category=document`);
    expect(out).toContain(`message_id=${MSG} index=1`);
    expect(out).toContain('見積.pdf');
    expect(out).toContain('小野');
    expect(out).toContain('2026-12-19 10:00');   // JST
    expect(out).toContain('★ 依頼が返信している投稿');
  });

  it('list_room_files: 無ければ「無い」と言う・本体が断ったらそう言う', async () => {
    const empty = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: fakeDocker(), fetchJson: fakeFetch({ '/files': { files: [], has_more: false } }) });
    expect(await empty.call('list_room_files', {})).toContain('添付はありません');
    const denied = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: fakeDocker(), fetchJson: fakeFetch({ '/files': { status: 403, error: '依頼した人がこのルームのメンバーではありません' } }) });
    expect(await denied.call('list_room_files', {})).toMatch(/^エラー: .*403/);
  });

  it('put_file_in_work: 中身を取り、番の箱の中で /work に書く (名前は引数・中身は標準入力・この PC のフォルダを通さない)', async () => {
    const data = Buffer.from('PK-xlsx-bytes');
    const got: Got[] = [];
    const d = fakeDocker();
    const w = ws();
    const b = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: w, docker: d, fetchJson: fakeFetch({ [`/api/bot/messages/${MSG}/media`]: xlsx(data) }, got) });
    const out = await b.call('put_file_in_work', { message_id: MSG, index: 0 });
    expect(got[0].url).toBe(`http://k/api/bot/messages/${MSG}/media?index=0`);
    const ex = d.calls.find((c) => c.args[0] === 'exec')!;
    expect(ex.args).toEqual(['exec', '-i', '-w', '/', w.holder, 'python3', '-I', '-c', PUT_SCRIPT, '売上.xlsx']);
    expect(Buffer.from(ex.input!, 'base64').equals(data)).toBe(true);
    expect(out).toContain('/work/売上.xlsx');
    expect(w.placed?.['売上.xlsx']).toBe(crypto.createHash('sha256').update(data).digest('hex'));
    expect(fs.readdirSync(w.dir)).toEqual([]);
  });

  it('PUT_SCRIPT: 既にある名前・リンクには書かない (O_EXCL | O_NOFOLLOW)、/work の直下だけ', () => {
    expect(PUT_SCRIPT).toContain('O_EXCL');
    expect(PUT_SCRIPT).toContain('O_NOFOLLOW');
    expect(PUT_SCRIPT).toContain("'/work/'");
    expect(PUT_SCRIPT).not.toContain('"');   // Windows の引数で崩れない
    expect(PUT_SCRIPT).not.toContain(String.fromCharCode(10));
  });

  it('put_file_in_work: 置き場が開いていなければ開く', async () => {
    const d = fakeDocker();
    const w = { ...ws(), opened: false };
    const b = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: w, docker: d, fetchJson: fakeFetch({ '/media': xlsx(Buffer.from('a')) }) });
    await b.call('put_file_in_work', { message_id: MSG });
    expect(d.calls[0].args.slice(0, 2)).toEqual(['volume', 'create']);
    expect(w.opened).toBe(true);
  });

  it('put_file_in_work: ID の形でない・大きすぎて中身が無い・使えない名前・数の上限', async () => {
    const d = fakeDocker();
    const mk = (media: unknown) => withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: d, fetchJson: fakeFetch({ '/media': media }) });
    expect(await mk(xlsx(Buffer.from('a'))).call('put_file_in_work', { message_id: '../x' })).toMatch(/^エラー: message_id/);
    expect(await mk({ file_name: '大.xlsx', file_size: 99_000_000, error: 'ファイルサイズが上限 (10MB) を超えています' }).call('put_file_in_work', { message_id: MSG })).toMatch(/^エラー: .*10MB/);
    // 使えない名前は file1.xlsx などに替えて置く (黙って断らない)
    const odd = await mk(xlsx(Buffer.from('a'), { file_name: '..' + String.fromCharCode(92) + 'con.xlsx' })).call('put_file_in_work', { message_id: MSG });
    expect(odd).toContain('/work/file1.xlsx');
    const b = mk(xlsx(Buffer.from('a')));
    for (let i = 0; i < ROOM_FILES_MAX; i++) await b.call('put_file_in_work', { message_id: MSG, index: 0 });
    expect(await b.call('put_file_in_work', { message_id: MSG, index: 0 })).toMatch(/^エラー: .*上限/);
  });

  it('put_file_in_work: 同じ名前を 2 回置くときは 2 つ目の名前を替える', async () => {
    const d = fakeDocker();
    const b = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: d, fetchJson: fakeFetch({ '/media': xlsx(Buffer.from('a')) }) });
    await b.call('put_file_in_work', { message_id: MSG });
    expect(await b.call('put_file_in_work', { message_id: MSG })).toContain('/work/売上 (2).xlsx');
  });

  it('put_file_in_work: 箱の中で書けなければエラーを返す', async () => {
    const d: DockerRunner = { async exec(args) { return args[0] === 'exec' ? { ...OK, code: 1, stderr: 'FileExistsError' } : OK; } };
    const b = withRoomFiles(base(), { login: async () => 'T', keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: d, fetchJson: fakeFetch({ '/media': xlsx(Buffer.from('a')) }) });
    expect(await b.call('put_file_in_work', { message_id: MSG })).toMatch(/^エラー: .*FileExistsError/);
  });
});

it('★ 監査 1: 中継の先にログインし、取った鍵 (Bearer) を毎回付ける。ログインは 1 便に 1 回', async () => {
  const seen: Array<string> = [];
  let logins = 0;
  const b = withRoomFiles(base(), { login: async (k) => { logins++; expect(k).toBe('http://k'); return 'TOKEN1'; }, keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: fakeDocker(),
    fetchJson: async (_u, t) => { seen.push(t); return { ok: true, status: 200, json: async () => ({ files: [], has_more: false }) }; } });
  await b.call('list_room_files', {});
  await b.call('list_room_files', {});
  expect(seen).toEqual(['TOKEN1', 'TOKEN1']);
  expect(logins).toBe(1);
});
it('ログインできなければエラーを返す (投げない)', async () => {
  const b = withRoomFiles(base(), { login: async () => { throw new Error('ログインできません (401)'); }, keyUrl: 'http://k', roomId: ROOM, ws: ws(), docker: fakeDocker(), fetchJson: fakeFetch({}) });
  expect(await b.call('list_room_files', {})).toMatch(/^エラー: .*ログインできません/);
});

describe('replyTargetId', () => {
  it('依頼の「対象 message (id=…)」を読む', () => {
    expect(replyTargetId(`前\n--- 対象 message (id="${MSG}", from "小野") ---\n本文`)).toBe(MSG);
    expect(replyTargetId('返信なし')).toBeUndefined();
  });
});

describe('copyOutputs は置いたまま変えていないファイルを出し直さない', () => {
  it('同じ中身なら出さない・変えたら出す', async () => {
    const w = ws();
    const zeros = (n: number) => Buffer.alloc(n);
    w.placed = { 'そのまま.xlsx': crypto.createHash('sha256').update(zeros(3)).digest('hex'), '直した.xlsx': crypto.createHash('sha256').update(Buffer.from('old')).digest('hex') };
    const files: Array<[string, number]> = [['そのまま.xlsx', 3], ['直した.xlsx', 3], ['新しい.png', 4]];
    const d: DockerRunner = {
      async exec(args) {
        if (args[0] === 'exec') return { ...OK, stdout: JSON.stringify({ files, top: 3, free: 1e8, ifree: 100 }) };
        if (args[0] === 'cp') { const n = args[1].replace(/^.*:\/work\//, ''); fs.writeFileSync(args[2], zeros(files.find(([x]) => x === n)![1])); return OK; }
        return OK;
      },
    };
    const out = await copyOutputs(w, d);
    expect(out.files.map((f) => f.name)).toEqual(['直した.xlsx', '新しい.png']);
    expect(out.skipped).toEqual([]);
  });
});
