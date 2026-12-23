/**
 * ★ 12-23 文字は Glimmer・画像の便だけ Gemma (docs/18 §6.11) の 2 つの守り (fable 監査 42 周目の直すべき 2 件)
 *
 * 1. 門 (ModelGate): router (--models-max 1) は別のモデルの頼みが来ると、今のモデルが空いた隙に入れ替える
 *    (12-23 実測: 「evicting idle LRU name=glimmer for a queued request」)。LH の便は何度もモデルを呼ぶので、
 *    文字の便と画像の便が重なると、段ごとに入れ替え (7〜20 秒) が起きうる。
 *    → 同じモデルの便は一緒に通し、違うモデルの便は今のモデルの便が全部終わるまで待たせる。待っている便がいる間は、
 *      後から来た同じモデルの便も並ばせる (待っている側が飢えない)
 * 2. やり直し (imageRedo): 「画像」の言葉が無い依頼 (「この図の題は?」「名刺の電話番号」) は文字のモデルに回り、
 *    取った画像が見えない。そのときは便ごと画像のモデルでやり直す (途中で替えない)。
 *    箱 (シェル) を動かした便はやり直さない (置き場にファイルが残っているので、2 回目が混ざる)
 */
import { ModelGate } from '../../src/lh/modelGate.mts';
import { imageRedo } from '../../src/lh/localRun.mts';
import { bridgeFromClients } from '../../src/lh/toolBridge.mts';

const tick = () => new Promise((r) => setImmediate(r));

describe('ModelGate', () => {
  test('同じモデルの便は一緒に通る', async () => {
    const g = new ModelGate();
    const r1 = await g.acquire('glimmer');
    const r2 = await g.acquire('glimmer');
    r1(); r2();
  });

  test('★ 違うモデルの便は、今のモデルの便が全部終わるまで待つ', async () => {
    const g = new ModelGate();
    const order: string[] = [];
    const a = await g.acquire('glimmer');
    const b = await g.acquire('glimmer');
    const pending = g.acquire('gemma').then((rel) => { order.push('gemma'); return rel; });
    await tick();
    expect(order).toEqual([]);
    a(); await tick();
    expect(order).toEqual([]);          // まだ 1 便残っている
    b(); const rel = await pending;
    expect(order).toEqual(['gemma']);
    rel();
  });

  test('★ 別のモデルが待っている間は、後から来た同じモデルの便も並ぶ (待っている側が飢えない)', async () => {
    const g = new ModelGate();
    const order: string[] = [];
    const a = await g.acquire('glimmer');
    const p1 = g.acquire('gemma').then((r) => { order.push('gemma'); return r; });
    const p2 = g.acquire('glimmer').then((r) => { order.push('glimmer2'); return r; });
    await tick();
    expect(order).toEqual([]);
    a();
    const r1 = await p1; await tick();
    expect(order).toEqual(['gemma']);   // glimmer2 は gemma の後
    r1();
    const r2 = await p2;
    expect(order).toEqual(['gemma', 'glimmer2']);
    r2();
  });

  test('待っている同じモデルの便はまとめて通す', async () => {
    const g = new ModelGate();
    const order: string[] = [];
    const a = await g.acquire('glimmer');
    const ps = [g.acquire('gemma'), g.acquire('gemma')].map((p, i) => p.then((r) => { order.push(`gemma${i}`); return r; }));
    a();
    const rs = await Promise.all(ps);
    expect(order.sort()).toEqual(['gemma0', 'gemma1']);
    rs.forEach((r) => r());
  });

  test('放すのは 1 回だけ効く (2 回呼んでも数がずれない)', async () => {
    const g = new ModelGate();
    const a = await g.acquire('glimmer');
    const b = await g.acquire('glimmer');
    a(); a();
    let got = false;
    const p = g.acquire('gemma').then((r) => { got = true; return r; });
    await tick();
    expect(got).toBe(false);            // b がまだ持っている
    b(); (await p)();
  });
});

describe('imageRedo', () => {
  const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;
  const on = env({ LH_LOCAL_MODEL: 'glimmer', LH_LOCAL_VISION_MODEL: 'gemma' });
  test('★ 文字のモデルの便で見えない画像があれば、画像のモデルでやり直す', () => {
    expect(imageRedo({ model: 'glimmer', vision: false }, 1, false, on)).toEqual({ model: 'gemma', vision: true });
  });
  test('見えない画像が無ければ・目つきの便なら・設定が無ければ、やり直さない', () => {
    expect(imageRedo({ model: 'glimmer', vision: false }, 0, false, on)).toBeNull();
    expect(imageRedo({ model: 'gemma', vision: true }, 2, false, on)).toBeNull();
    expect(imageRedo({ model: 'glimmer', vision: false }, 1, false, env({ LH_LOCAL_MODEL: 'glimmer' }))).toBeNull();
  });
  test('★ 箱を動かした便はやり直さない (置き場にファイルが残っている)', () => {
    expect(imageRedo({ model: 'glimmer', vision: false }, 1, true, on)).toBeNull();
  });
});

describe('bridgeFromClients の見えない画像の数', () => {
  const client = (content: Array<Record<string, unknown>>) => ({
    listTools: async () => ({ tools: [{ name: 'get_message_media', description: '', inputSchema: { type: 'object', properties: {} } }] }),
    callTool: async () => ({ content }),
    close: async () => {},
  });
  const img = [{ type: 'text', text: 'm1' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'image', data: 'BBBB', mimeType: 'image/png' }];

  test('★ 目が無い便では、渡せなかった画像を数える', async () => {
    const b = await bridgeFromClients([{ client: client(img) as never, allow: ['get_message_media'] }], { vision: false });
    expect(b.hiddenImages).toBe(0);
    await b.call('get_message_media', {});
    expect(b.hiddenImages).toBe(2);
  });

  test('目がある便では数えない (渡している)', async () => {
    const b = await bridgeFromClients([{ client: client(img) as never, allow: ['get_message_media'] }], { vision: true });
    await b.call('get_message_media', {});
    expect(b.hiddenImages).toBe(0);
  });
});
