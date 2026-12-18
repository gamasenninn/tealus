/**
 * LH 段階 4 — 道具の橋: MCP の道具を、許可リストに絞ってローカルのループへ渡す (12-18 fable 監査 A2〜A5・D)。
 * ★ 見せないだけでなく、呼ぶ直前にも名前で断る (モデルが名前を作ることがある)
 * ★ 画像は中身を渡さず 1 行に置き換える (32k の枠を埋めて前置きが黙って切られる)
 * ★ get_messages の limit に下限 (§6.9: 小さいモデルは limit:1 しか取らず、言葉では直らなかった)
 */
import { bridgeFromClients, LOCAL_TEALUS_TOOLS, type McpLike } from '../../src/lh/toolBridge.mts';

function fakeClient(names: string[], reply: (name: string, args: Record<string, unknown>) => unknown = () => ({ content: [{ type: 'text', text: 'ok' }] }), calls: Array<{ name: string; args: Record<string, unknown> }> = []): McpLike & { closed: boolean } {
  const c = {
    closed: false,
    async listTools() { return { tools: names.map((n) => ({ name: n, description: `${n} の説明`, inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } })) }; },
    async callTool({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) { calls.push({ name, args }); return reply(name, args) as never; },
    async close() { c.closed = true; },
  };
  return c;
}

describe('LOCAL_TEALUS_TOOLS (12-18 fable D)', () => {
  it('読むだけの 6 つ。書く道具・外へ出る道具・文字起こしは入れない', () => {
    expect([...LOCAL_TEALUS_TOOLS].sort()).toEqual(['get_message_edit_history', 'get_message_media', 'get_messages', 'list_rooms', 'read_document', 'search_messages']);
    for (const bad of ['send_message', 'edit_message', 'transcribe_media', 'generate_and_send_image', 'send_file', 'mark_read', 'join_room', 'add_task']) {
      expect(LOCAL_TEALUS_TOOLS).not.toContain(bad);
    }
  });
});

describe('bridgeFromClients', () => {
  it('許可リストの道具だけを Ollama の形で見せる', async () => {
    const b = await bridgeFromClients([{ client: fakeClient(['list_rooms', 'send_message', 'get_messages']), allow: ['list_rooms', 'get_messages'] }]);
    expect(b.specs.map((s) => s.function.name)).toEqual(['list_rooms', 'get_messages']);
    expect(b.specs[0]).toEqual({ type: 'function', function: { name: 'list_rooms', description: 'list_rooms の説明', parameters: { type: 'object', properties: { limit: { type: 'number' } } } } });
  });

  it('★ 許可の外は呼ぶ直前にも断り、MCP まで届かせない。断った数を数える', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const b = await bridgeFromClients([{ client: fakeClient(['list_rooms', 'send_message'], undefined, calls), allow: ['list_rooms'] }]);
    await expect(b.call('send_message', { content: 'x' })).rejects.toThrow(/許可されていない/);
    expect(calls).toEqual([]);
    expect(b.refused).toEqual(['send_message']);
  });

  it('文字の結果はつなげて返す。isError は「エラー:」を付ける', async () => {
    const b = await bridgeFromClients([{
      client: fakeClient(['list_rooms', 'get_messages'], (n) => (n === 'list_rooms'
        ? { content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }
        : { isError: true, content: [{ type: 'text', text: '403' }] })),
      allow: ['list_rooms', 'get_messages'],
    }]);
    expect(await b.call('list_rooms', {})).toBe('A\nB');
    expect(await b.call('get_messages', {})).toBe('エラー: 403');
  });

  it('★ 画像は中身を渡さず 1 行に置き換える', async () => {
    const b = await bridgeFromClients([{
      client: fakeClient(['get_message_media'], () => ({ content: [{ type: 'text', text: '添付 1 件' }, { type: 'image', data: 'x'.repeat(100_000), mimeType: 'image/png' }] })),
      allow: ['get_message_media'],
    }]);
    const out = await b.call('get_message_media', {});
    expect(out).toContain('添付 1 件');
    expect(out).toMatch(/画像 \(image\/png\)。中身はこの AI には見られません/);
    expect(out.length).toBeLessThan(200);
  });

  it('★ get_messages の limit は 20 を下回らせない (指定が無ければ触らない)', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const b = await bridgeFromClients([{ client: fakeClient(['get_messages'], undefined, calls), allow: ['get_messages'] }]);
    await b.call('get_messages', { room_id: 'r', limit: 1 });
    await b.call('get_messages', { room_id: 'r', limit: 50 });
    await b.call('get_messages', { room_id: 'r' });
    expect(calls.map((c) => c.args)).toEqual([{ room_id: 'r', limit: 20 }, { room_id: 'r', limit: 50 }, { room_id: 'r' }]);
  });

  describe('★ 12-18 search_messages: 言葉が複数で 0 件なら、ハーネスが言葉ごとに探し直す (本体の検索は語句全体の ILIKE。gemma は 0 件で諦める)', () => {
    const hit = (id: string) => ({ message_id: id, snippet: id });
    const reply = (_n: string, a: Record<string, unknown>) => {
      const q = String(a.q);
      const table: Record<string, unknown[]> = { '目標': [hit('m1'), hit('m2')], '朝礼': [hit('m2'), hit('m3')] };
      return { content: [{ type: 'text', text: JSON.stringify({ results: table[q] ?? [], has_more: false }) }] };
    };

    it('言葉ごとに探して、重ならないように合わせ、探し直したと書く', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages'], reply, calls), allow: ['search_messages'] }]);
      const out = await b.call('search_messages', { q: '目標　朝礼 いくら', room_id: 'r' });
      expect(calls.map((c) => c.args)).toEqual([
        { q: '目標　朝礼 いくら', room_id: 'r' },
        { q: '目標', room_id: 'r' }, { q: '朝礼', room_id: 'r' }, { q: 'いくら', room_id: 'r' },
      ]);
      expect(out).toMatch(/ハーネスから.*0 件.*言葉ごと/);
      const json = JSON.parse(out.slice(out.indexOf('{')));
      expect(json.results.map((r: { message_id: string }) => r.message_id)).toEqual(['m1', 'm2', 'm3']);
    });

    it('1 語・当たりがある・q が無いときは探し直さない', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages'], reply, calls), allow: ['search_messages'] }]);
      await b.call('search_messages', { q: 'なし' });
      await b.call('search_messages', { q: '目標' });
      await b.call('search_messages', { room_id: 'r' });
      expect(calls).toHaveLength(3);
    });

    it('言葉ごとでも 0 件なら、そう書いて元の結果を返す', async () => {
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages'], reply), allow: ['search_messages'] }]);
      const out = await b.call('search_messages', { q: 'あ い' });
      expect(out).toMatch(/言葉ごとに探しても 0 件/);
    });
  });

  describe('★ 12-18 B: 日付で絞った検索が 0 件なら、前後 7 日に広げて探し直す (「10 日は無いが 16 日ならある」と言えるように)', () => {
    const reply = (_n: string, a: Record<string, unknown>) => {
      const wide = a.since === '2026-12-03T00:00:00' && a.until === '2026-12-18T00:00:00';
      return { content: [{ type: 'text', text: JSON.stringify({ results: wide && a.q === '朝礼' ? [{ message_id: 'v16', created_at: '2026-12-16T02:00:00Z', snippet: '朝礼の動画' }] : [] }) }] };
    };

    it('since / until を前後 7 日に広げ、別の日の物だと書き添える', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages'], reply, calls), allow: ['search_messages'] }]);
      const out = await b.call('search_messages', { q: '朝礼', since: '2026-12-10T00:00:00', until: '2026-12-11T00:00:00' });
      expect(calls.at(-1)!.args).toEqual({ q: '朝礼', since: '2026-12-03T00:00:00', until: '2026-12-18T00:00:00' });
      expect(out).toMatch(/ハーネスから.*指定の日付では 0 件.*前後 7 日.*別の日の物/);
      expect(out).toContain('v16');
    });

    it('日付の指定が無ければ広げない・広げても 0 件ならそう書く', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages'], reply, calls), allow: ['search_messages'] }]);
      await b.call('search_messages', { q: '朝礼' });
      expect(calls).toHaveLength(1);
      const out = await b.call('search_messages', { q: 'なし', since: '2026-12-10T00:00:00' });
      expect(out).toMatch(/前後 7 日に広げても 0 件/);
    });

    it('日付の形が読めなければ広げない', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages'], reply, calls), allow: ['search_messages'] }]);
      await b.call('search_messages', { q: '朝礼', since: 'きのう' });
      expect(calls).toHaveLength(1);
    });
  });

  it('★ 12-18 execute_sql の結果の頭に行数を書く (長くて切られると、qwen が 25 行を 13,722 件と言った)', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ ID: i }));
    const text = JSON.stringify({ success: true, data: { statements: [{ sql: 'SELECT 1', rows, count: 25 }, { sql: 'SELECT 2', rows: [], count: 0 }] } });
    const b = await bridgeFromClients([{ client: fakeClient(['execute_sql'], () => ({ content: [{ type: 'text', text }] })), allow: ['execute_sql'] }]);
    const out = await b.call('execute_sql', { sql: 'x' });
    expect(out.startsWith('(ハーネスから: 結果は 1 つ目 25 行・2 つ目 0 行。数を答えるときはこの行数を使うこと)\n')).toBe(true);
    const b2 = await bridgeFromClients([{ client: fakeClient(['execute_sql'], () => ({ content: [{ type: 'text', text: 'エラーではない文' }] })), allow: ['execute_sql'] }]);
    expect(await b2.call('execute_sql', { sql: 'x' })).toBe('エラーではない文');
  });

  describe('★ 12-18 fullText: 検索で当たった投稿が 3 件までなら、全文を添える (抜き出しだけで表の見出しが見えず、実績を予測と読んだ)', () => {
    const hits = (n: number) => JSON.stringify({ results: Array.from({ length: n }, (_, i) => ({ message_id: `m${i}`, snippet: '…| 11月 | 1,923万円 |…' })) });
    const reply = (n: number) => (name: string, a: Record<string, unknown>) =>
      name === 'search_messages' ? { content: [{ type: 'text', text: hits(n) }] }
        : { content: [{ type: 'text', text: JSON.stringify({ message_id: a.message_id, created_at_local: '2026-12-16 11:12', current_content: `| 月 | 14日時点 | 28〜29日時点 |\n全文 ${String(a.message_id)}` }) }] };

    it('3 件までなら get_message_edit_history で全文を取り、結果の後ろに足す', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const b = await bridgeFromClients([{ client: fakeClient(['search_messages', 'get_message_edit_history'], reply(2), calls), allow: ['search_messages', 'get_message_edit_history'] }], { fullText: true });
      const out = await b.call('search_messages', { q: '11月' });
      expect(calls.filter((c) => c.name === 'get_message_edit_history').map((c) => c.args.message_id)).toEqual(['m0', 'm1']);
      expect(out).toMatch(/ハーネスから: 当たった 2 件の全文を添えます/);
      expect(out).toContain('14日時点 | 28〜29日時点');
      expect(out).toContain('全文 m1');
    });

    it('4 件以上・0 件・fullText なしなら足さない', async () => {
      for (const [n, opts] of [[4, { fullText: true }], [0, { fullText: true }], [2, {}]] as const) {
        const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
        const b = await bridgeFromClients([{ client: fakeClient(['search_messages', 'get_message_edit_history'], reply(n), calls), allow: ['search_messages', 'get_message_edit_history'] }], opts);
        await b.call('search_messages', { q: 'x' });
        expect(calls.filter((c) => c.name === 'get_message_edit_history')).toEqual([]);
      }
    });
  });

  it('道具の名前で持ち主の MCP に振り分け、close で全部閉じる', async () => {
    const a = fakeClient(['list_rooms']);
    const d = fakeClient(['execute_sql']);
    const b = await bridgeFromClients([{ client: a, allow: ['list_rooms'] }, { client: d, allow: ['execute_sql'] }]);
    expect(b.specs.map((s) => s.function.name)).toEqual(['list_rooms', 'execute_sql']);
    await b.close();
    expect(a.closed && d.closed).toBe(true);
  });
});
