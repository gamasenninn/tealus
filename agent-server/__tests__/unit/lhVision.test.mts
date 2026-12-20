/**
 * LH 12-19 夜 (小野さん A) — 画像を手元のモデルに見せる (LH_LOCAL_VISION=1 のときだけ)。
 * ★ 既定は今までどおり: 画像は中身を渡さず 1 行に置き換える (枠を埋めない)
 * ★ 見せるときは、道具の結果の後に「ハーネスから: 画像を添えます」の利用者の発言として載せる
 *   (道具の結果に画像を入れられない口があるため)。1 回の呼び出しで 3 枚まで
 */
import { bridgeFromClients, type McpLike } from '../../src/lh/toolBridge.mts';
import { runLocalLoop, type LoopTools } from '../../src/lh/localLoop.mts';
import { makeOpenAiPort, type ChatMessage, type ChatResult, type ModelPort } from '../../src/lh/modelPort.mts';

const JPEG = '/9j/4AAQSkZJRg==';
const PNG = 'iVBORw0KGgo=';

function mediaClient(images: Array<{ data: string; mimeType: string }>): McpLike {
  return {
    async listTools() { return { tools: [{ name: 'get_message_media', inputSchema: { type: 'object', properties: {} } }] }; },
    async callTool() {
      return { content: [{ type: 'text', text: 'メディア 1 件' }, ...images.map((i) => ({ type: 'image', ...i }))] } as never;
    },
    async close() {},
  };
}

describe('bridgeFromClients の画像 (vision)', () => {
  it('既定では画像を 1 行に置き換え、takeImages は空', async () => {
    const b = await bridgeFromClients([{ client: mediaClient([{ data: JPEG, mimeType: 'image/jpeg' }]), allow: ['get_message_media'] }]);
    const out = await b.call('get_message_media', {});
    expect(out).toMatch(/見られません/);
    expect(b.takeImages?.() ?? []).toEqual([]);
  });

  it('vision: true なら画像を取り置き、本文には「下に添えます」と書く。取ったら空になる。3 枚まで', async () => {
    const imgs = [1, 2, 3, 4].map(() => ({ data: JPEG, mimeType: 'image/jpeg' }));
    const b = await bridgeFromClients([{ client: mediaClient(imgs), allow: ['get_message_media'] }], { vision: true });
    const out = await b.call('get_message_media', {});
    expect(out).toMatch(/添えます/);
    expect(out).not.toMatch(/見られません/);
    expect(b.takeImages!()).toEqual([JPEG, JPEG, JPEG]);
    expect(b.takeImages!()).toEqual([]);
  });
});

describe('runLocalLoop の画像', () => {
  it('道具が画像を出したら、結果の後に画像つきの利用者の発言を足す', async () => {
    const seen: ChatMessage[][] = [];
    let i = 0;
    const port: ModelPort = {
      model: 'fake',
      async chat(messages): Promise<ChatResult> {
        seen.push(messages.map((m) => ({ ...m })));
        const msg: ChatMessage = i++ === 0
          ? { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_message_media', arguments: {} } }] }
          : { role: 'assistant', content: '見えました' };
        return { message: msg, model: 'fake', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false };
      },
    };
    let pending = [PNG];
    const tools: LoopTools = {
      specs: [{ type: 'function', function: { name: 'get_message_media', description: '', parameters: { type: 'object', properties: {} } } }],
      async call() { return 'メディア 1 件 (画像は下に添えます)'; },
      takeImages() { const p = pending; pending = []; return p; },
    };
    const r = await runLocalLoop({ system: 's', request: 'q', port, tools, now: () => 0 });
    expect(r.answer).toBe('見えました');
    const second = seen[1];
    const last = second[second.length - 1];
    expect(second[second.length - 2]).toMatchObject({ role: 'tool', tool_name: 'get_message_media' });
    expect(last).toMatchObject({ role: 'user', images: [PNG] });
    expect(last.content).toMatch(/ハーネスから/);
  });
});

describe('makeOpenAiPort の画像', () => {
  it('images のある発言は、文と data URL の画像の並びにして送る (種類は頭の数文字から)', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const f = (async (_u: string, init: { body: string }) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: {} }), text: async () => '' };
    }) as unknown as typeof fetch;
    const port = makeOpenAiPort({ baseUrl: 'http://x', model: 'm', numCtx: 8192, fetch: f });
    await port.chat([{ role: 'user', content: '画像です', images: [JPEG, PNG] }], [], 1000);
    const sent = (calls[0].messages as Array<Record<string, unknown>>)[0];
    expect(sent).toEqual({ role: 'user', content: [
      { type: 'text', text: '画像です' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG}` } },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
    ] });
  });
});

import { localSystemPrompt, imageRequirement, calcRequirement, IMAGE_NUDGE_SHELL } from '../../src/lh/localRun.mts';

describe('画像を見せるときの指示と促し (12-19: 指示が「画像は見られない」のままで、目があっても取りに行かなかった)', () => {
  it('既定の指示は今までどおり「画像の中身は見られない」', () => {
    expect(localSystemPrompt(new Date('2026-12-18T03:00:00Z'), ['get_message_media'])).toMatch(/画像の中身は見られない/);
  });
  it('vision なら「get_message_media で取れば見られる」に替わる', () => {
    const p = localSystemPrompt(new Date('2026-12-18T03:00:00Z'), ['get_message_media'], { vision: true });
    expect(p).not.toMatch(/画像の中身は見られない/);
    expect(p).toMatch(/get_message_media/);
  });
  it('vision で依頼に画像・写真があれば、get_message_media を必ず呼ぶ促しを返す。それ以外は無し', () => {
    expect(imageRequirement('12月16日の画像投稿の文字おこし', true)).toMatchObject({ name: 'get_message_media' });
    expect(imageRequirement('この写真の値段', true)?.nudge).toMatch(/get_message_media/);
    expect(imageRequirement('12月16日の画像投稿の文字おこし', false)).toBeUndefined();
    expect(imageRequirement('売上の予測', true)).toBeUndefined();
  });

  it('★ 12-20 箱があるときは、読む依頼も作る依頼も同じ条件つきの促し (言い方で見分けない、監査 10 周目)', () => {
    const read = ['昨日の写真の数字をグラフにして', 'さっきの画像の表をグラフにして', '田中さんが送ってくれた写真のデータをグラフにして', '12/16 の写真にある売上をグラフにして', 'スクリーンショットの内容をグラフにして', 'レシートの写真を集計してグラフにして', '画像の内容を読み取って png のグラフを作って', '写真を参考にグラフを作成して'];
    const make = ['https://example.com の QR コードの画像を作って', 'QR コードを画像にして', '祝日の一覧を画像で出力して', 'ロゴっぽい画像を生成して', 'pip で qrcode を入れて、https://example.com の QR コードの画像 (png) を作って'];
    for (const q of [...read, ...make]) expect(imageRequirement(q, true, true)).toEqual({ name: 'get_message_media', nudge: IMAGE_NUDGE_SHELL, keepIfIgnored: true });
    expect(IMAGE_NUDGE_SHELL).toMatch(/読む依頼なら[^。]*get_message_media/);
    expect(IMAGE_NUDGE_SHELL).toMatch(/新しく作る依頼なら[^。]*そのまま/);
    // 箱が無ければ今までの促し (作れないので読む依頼だけのはず)
    expect(imageRequirement('QR コードの画像を作って', true, false)?.nudge).toMatch(/^依頼は画像のことです/);
    expect(imageRequirement('売上の予測', true, true)).toBeUndefined();
  });
});

describe('runLocalLoop の requiredTool', () => {
  function port(replies: ChatMessage[], seen: ChatMessage[][]): ModelPort {
    let i = 0;
    return { model: 'f', async chat(m) { seen.push(m.map((x) => ({ ...x }))); return { message: replies[Math.min(i++, replies.length - 1)], model: 'f', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
  }
  const tools: LoopTools = {
    specs: ['get_message_media', 'search_messages'].map((n) => ({ type: 'function' as const, function: { name: n, description: '', parameters: { type: 'object', properties: {} } } })),
    async call() { return 'ok'; },
  };
  it('ほかの道具を使っていても、決めた道具を呼ばずに答えたら 1 回だけ促す', async () => {
    const seen: ChatMessage[][] = [];
    const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [{ name: 'get_message_media', nudge: '<<画像を取って>>' }], port: port([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_messages', arguments: {} } }] },
      { role: 'assistant', content: '見えません' },
      { role: 'assistant', content: '見えません2' },
    ], seen) });
    expect(seen[2].at(-1)).toMatchObject({ role: 'user', content: '<<画像を取って>>' });
    expect(r.answer).toBe('見えません2');
  });
  it('決めた道具を呼んでいれば促さない', async () => {
    const seen: ChatMessage[][] = [];
    const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [{ name: 'get_message_media', nudge: '<<画像を取って>>' }], port: port([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_message_media', arguments: {} } }] },
      { role: 'assistant', content: '読めました' },
    ], seen) });
    expect(r.answer).toBe('読めました');
    expect(seen).toHaveLength(2);
  });
  it('★ 12-20 keepIfIgnored: 促しても呼ばずに答えたら、促す前の答えを使う (「承知しました」で潰さない)', async () => {
    const seen: ChatMessage[][] = [];
    const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [{ name: 'get_message_media', nudge: '<<要るなら取って>>', keepIfIgnored: true }], port: port([
      { role: 'assistant', content: 'QR コードを作りました' },
      { role: 'assistant', content: '承知いたしました' },
    ], seen) });
    expect(seen[1].at(-1)).toMatchObject({ role: 'user', content: '<<要るなら取って>>' });
    expect(r.answer).toBe('QR コードを作りました');
  });
  it('★ 12-20 keepIfIgnored: 促しで道具を呼んだら、その後の答えを使う', async () => {
    const seen: ChatMessage[][] = [];
    const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [{ name: 'get_message_media', nudge: '<<要るなら取って>>', keepIfIgnored: true }], port: port([
      { role: 'assistant', content: '見ずに答えた' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_message_media', arguments: {} } }] },
      { role: 'assistant', content: '画像を見て答えた' },
    ], seen) });
    expect(r.answer).toBe('画像を見て答えた');
  });

  describe('★ 監査 11 周目: kept とほかの促し・時間切れ・記録', () => {
    const img = { name: 'get_message_media', nudge: '<<要るなら取って>>', keepIfIgnored: true };
    const toolsC: LoopTools = {
      specs: ['get_message_media', 'search_messages', 'calculate'].map((n) => ({ type: 'function' as const, function: { name: n, description: '', parameters: { type: 'object', properties: {} } } })),
      async call() { return 'ok'; },
    };
    it('戻した後も、残りの促し (calculate) は出る。積む文は戻した答え', async () => {
      const seen: ChatMessage[][] = [];
      const r = await runLocalLoop({ system: 's', request: 'q', tools: toolsC, now: () => 0, requiredTools: [img, { name: 'calculate', nudge: '<<計算して>>' }], port: port([
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_messages', arguments: {} } }] },
        { role: 'assistant', content: '合計は 100 です' },
        { role: 'assistant', content: 'OK' },
        { role: 'assistant', content: '計算せずに答え直し' },
      ], seen) });
      expect(seen[3].at(-1)).toMatchObject({ role: 'user', content: '<<計算して>>' });
      expect(seen[3].at(-2)).toMatchObject({ role: 'assistant', content: '合計は 100 です' });
      expect(r.answer).toBe('計算せずに答え直し');
      expect(r.steps[2].keptAnswer).toEqual({ dropped: 'OK' });
    });
    it('戻した後も、道具を 1 つも使っていなければ o.nudge は出る', async () => {
      const seen: ChatMessage[][] = [];
      await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, nudge: '<<道具を使って>>', requiredTools: [img], port: port([
        { role: 'assistant', content: '確かめます' },
        { role: 'assistant', content: 'OK' },
        { role: 'assistant', content: '最後' },
      ], seen) });
      expect(seen[2].at(-1)).toMatchObject({ role: 'user', content: '<<道具を使って>>' });
    });
    it('促しの直後に時間が尽きたら、促す前の答え (「OK」を答えにしない)', async () => {
      let t = 0;
      const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => t, budgetMs: 100_000, finalReserveMs: 10_000, requiredTools: [img], port: { model: 'f', async chat() { t = 200_000; return { message: { role: 'assistant', content: '作成しました' }, model: 'f', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } } });
      expect(r).toMatchObject({ answer: '作成しました', stopped: 'time' });
    });
    it('促しの次の呼び出しが落ちたら、促す前の答え', async () => {
      let i = 0;
      const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [img], port: { model: 'f', async chat() { if (i++ === 0) return { message: { role: 'assistant', content: '作成しました' }, model: 'f', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; throw new Error('時間切れ'); } } });
      expect(r).toMatchObject({ answer: '作成しました', stopped: 'answer', error: '時間切れ' });
    });
    it('空の答えのあとの「OK」は答えにしない (戻して「ここまでで答えて」に乗る)', async () => {
      const seen: ChatMessage[][] = [];
      const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [img], port: port([
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_messages', arguments: {} } }] },
        { role: 'assistant', content: '' },
        { role: 'assistant', content: 'OK' },
        { role: 'assistant', content: 'ここまでの答え' },
      ], seen) });
      expect(r.answer).toBe('ここまでの答え');
      expect(seen[3].at(-1)?.content).toMatch(/ここまでで道具を使うのは終わり/);
    });
    it('知らない道具・同じ呼び出しのくり返しでは kept を消さない', async () => {
      const r = await runLocalLoop({ system: 's', request: 'q', tools, now: () => 0, requiredTools: [img], port: port([
        { role: 'assistant', content: '作成しました' },
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'no_such_tool', arguments: {} } }] },
        { role: 'assistant', content: '承知しました' },
      ], []) });
      expect(r.answer).toBe('作成しました');
    });
  });
});

describe('合計の計算を calculate に (12-19: 画像から読んだ 6 つの数を暗算で足して外した)', () => {
  it('計算の道具があって、依頼が合計・総額・合わせて・計算なら calculate を促す。それ以外は無し', () => {
    expect(calcRequirement('12月9日の納品機詳細の画像の合計金額', true)).toMatchObject({ name: 'calculate' });
    expect(calcRequirement('見積を合わせていくら', true)?.nudge).toMatch(/calculate/);
    expect(calcRequirement('12月9日の納品機詳細の画像の合計金額', false)).toBeUndefined();
    expect(calcRequirement('目標っていくらに変えたっけ', true)).toBeUndefined();
  });
  it('見るのは「ユーザーの質問:」の行だけ (部屋の直近に画像や合計の投稿があっても促さない)', () => {
    const full = ['## この部屋の直近', '- [12-16 Claude image] 画像の合計', '', 'ユーザーの質問: 1人2,000円を27万人に配るといくら'].join('\n');
    expect(imageRequirement(full, true)).toBeUndefined();
    expect(calcRequirement(full, true)).toBeUndefined();
    expect(imageRequirement(['## 直近', '- 売上', '', 'ユーザーの質問: この写真の値段'].join('\n'), true)).toMatchObject({ name: 'get_message_media' });
  });
  it('決めた道具が 2 つなら、呼んでいない方を順に 1 回ずつ促す', async () => {
    const seen: ChatMessage[][] = [];
    let i = 0;
    const replies: ChatMessage[] = [
      { role: 'assistant', content: 'a' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_message_media', arguments: {} } }] },
      { role: 'assistant', content: 'b' },
      { role: 'assistant', content: 'c' },
    ];
    const port: ModelPort = { model: 'f', async chat(m) { seen.push(m.map((x) => ({ ...x }))); return { message: replies[Math.min(i++, replies.length - 1)], model: 'f', promptTokens: 1, outputTokens: 1, seconds: 0, truncatedSuspect: false }; } };
    const tools: LoopTools = {
      specs: ['get_message_media', 'calculate'].map((n) => ({ type: 'function' as const, function: { name: n, description: '', parameters: { type: 'object', properties: {} } } })),
      async call() { return 'ok'; },
    };
    const r = await runLocalLoop({ system: 's', request: 'q', tools, port, now: () => 0, requiredTools: [{ name: 'get_message_media', nudge: '<<画像>>' }, { name: 'calculate', nudge: '<<計算>>' }] });
    expect(seen[1].at(-1)).toMatchObject({ content: '<<画像>>' });
    expect(seen[3].at(-1)).toMatchObject({ content: '<<計算>>' });
    expect(r.answer).toBe('c');
  });
});
