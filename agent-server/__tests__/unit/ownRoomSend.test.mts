/**
 * AI が「自分の部屋へもう送ったか」の判定 (2 通返さないため) を 1 つに (改善ループ 70、#649 B-4)
 *
 * ★ Light (lightV2.mts) と Deep (deepCodex.mts) に同じ判定が別々に書いてあり、テストが 0 だった。
 *   判定は tealus-mcp の send_message の返り値の形 ({"message":{"room_id":…}}) に頼っていて、
 *   形が変わると黙って偽になり、2 通返すに戻る
 */
import fs from 'node:fs';
import path from 'node:path';
import { sentToOwnRoom } from '../../src/lib/ownRoomSend.mts';

const ROOM = 'a368e06d-dcb4-4a49-ba7c-a0866895011c';
// ★ 本番の記録 (2026-11-16 11:25:03 [LightV2] mcp_tool_call OK: server=tealus tool=send_message) と同じ形
const result = (roomId: string) => ({ content: [{ type: 'text', text: JSON.stringify({ message: { id: 'm1', room_id: roomId, content: 'hi' } }, null, 2) }] });

describe('sentToOwnRoom', () => {
  it('★ 自分の部屋への send_message が終わっていれば真', () => {
    expect(sentToOwnRoom({ tool: 'send_message', status: 'completed', result: result(ROOM) }, ROOM)).toBe(true);
  });
  it('状態が書かれていない (古い形) ときも、結果が合えば真', () => {
    expect(sentToOwnRoom({ tool: 'send_message', result: result(ROOM) }, ROOM)).toBe(true);
  });
  it('別の部屋・別の道具・失敗・結果が読めないときは偽', () => {
    expect(sentToOwnRoom({ tool: 'send_message', status: 'completed', result: result('other') }, ROOM)).toBe(false);
    expect(sentToOwnRoom({ tool: 'get_messages', status: 'completed', result: result(ROOM) }, ROOM)).toBe(false);
    expect(sentToOwnRoom({ tool: 'send_message', status: 'failed', result: result(ROOM) }, ROOM)).toBe(false);
    expect(sentToOwnRoom({ tool: 'send_message', status: 'completed', result: { content: [{ type: 'text', text: 'エラー: …' }] } }, ROOM)).toBe(false);
    expect(sentToOwnRoom({ tool: 'send_message', status: 'completed' }, ROOM)).toBe(false);
    expect(sentToOwnRoom(null, ROOM)).toBe(false);
  });

  it('★ Light と Deep はこの関数で決める (判定を手で写さない)', () => {
    for (const rel of ['agents/lightV2.mts', 'agents/deepCodex.mts']) {
      const text = fs.readFileSync(path.join(import.meta.dirname, '../../src', rel), 'utf8');
      expect([rel, /sentToOwnRoom\(|ownRoomSentText\(/.test(text)]).toEqual([rel, true]);
      expect([rel, /finalAlreadyDelivered\([^)]*deliveredFile\)/.test(text)]).toEqual([rel, true]);
      // ★ 改善ループ 154: 「ファイルを渡したか」を控える行と、それを渡す所まで見る (字があるだけの見張りだった)
      expect([rel, /isDeliveryToolCall\(/.test(text)]).toEqual([rel, true]);   // ★ 飛ばすかは中身で決める (2026-12-04 監査 4)
      expect([rel, /parsed\?\.message\?\.room_id/.test(text)]).toEqual([rel, false]);
    }
  });
});

import { ownRoomSentText, finalAlreadyDelivered, isDeliveryToolCall } from '../../src/lib/ownRoomSend.mts';

describe('★ 自分の部屋へ送ったあとの「最後の答え」を捨てるかどうか (2026-12-04 監査 4)', () => {
  const sent = (roomId: string, content: string) => ({ tool: 'send_message', status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify({ message: { id: 'm1', room_id: roomId, content } }) }] } });

  it('ownRoomSentText: 自分の部屋へ送った本文を返す。別の部屋・別の道具・失敗は null', () => {
    expect(ownRoomSentText(sent(ROOM, '調べます'), ROOM)).toBe('調べます');
    expect(ownRoomSentText(sent('other', '調べます'), ROOM)).toBeNull();
    expect(ownRoomSentText({ tool: 'get_messages', status: 'completed', result: result(ROOM) }, ROOM)).toBeNull();
    expect(ownRoomSentText({ ...sent(ROOM, 'x'), status: 'failed' }, ROOM)).toBeNull();
    expect(ownRoomSentText(null, ROOM)).toBeNull();
  });

  it('★ 途中経過だけを送り、最後の答えが本体のとき: 答えを捨てない (以前は 1 回でも送ると中身を見ずに捨てた)', () => {
    const answer = '昨日の売上は 12 件、合計 345,000 円でした。内訳は次のとおりです。\n' + '・A 社 120,000 円\n'.repeat(5);
    expect(finalAlreadyDelivered(answer, ['いま調べています。少しお待ちください'])).toBe(false);
  });

  it('答えそのものを自分で送り、最後が短い一言のとき: 送らない (2 通返さない。本番で 26 回中 8 回がこの形)', () => {
    const answer = '読み取った内容は次のとおりです。\n' + '1 行目の文字起こし\n'.repeat(30);
    expect(finalAlreadyDelivered('部屋に投稿しました。', [answer])).toBe(true);
    expect(finalAlreadyDelivered('3 通に分けて投稿しました。', [answer, answer, answer])).toBe(true);
  });

  it('最後の答えが、送った文と同じ・送った文に含まれているとき: 送らない', () => {
    const answer = '在庫は 3 台です。' + 'あ'.repeat(200);
    expect(finalAlreadyDelivered(answer, [answer])).toBe(true);
    expect(finalAlreadyDelivered('  ' + answer + '\n', ['前置き\n' + answer])).toBe(true);
  });

  it('最後の答えが送った文とほぼ同じ長さの言い直しのとき: 送らない (二重を避ける側に倒す)', () => {
    const a = 'あ'.repeat(300);
    expect(finalAlreadyDelivered('い'.repeat(330), [a])).toBe(true);
  });

  it('★ 含まれているかは空白と改行だけを無視して比べる (英字は落とさない)', () => {
    // 2 通に分けて送った長い答えの 1 通目と同じ文を、改行の位置だけ変えて最後に返した → 届いている
    const part = 'sales summary: ' + 'x'.repeat(100);
    expect(finalAlreadyDelivered('sales  summary:\n' + 'x'.repeat(100), [part])).toBe(true);
    // 「s」を落として比べると同じに見えてしまう別の文 (長さの決まりでは「届いていない」側) は、届いていない
    const short = 'ok';
    const long = 'results: ' + 'すべての結果です。'.repeat(10);
    expect(finalAlreadyDelivered(long, [short])).toBe(false);
    expect(finalAlreadyDelivered('assess', ['ae' + 'え'.repeat(0)])).toBe(false);
  });

  it('何も送っていなければ、届いていない', () => {
    expect(finalAlreadyDelivered('答え', [])).toBe(false);
  });

  describe('送ったのが途中経過だけのとき (12-05 小野さん判断)', () => {
    // 長さの決まりだけだと、答えが途中経過より短いときに必ず「届いている」になり、答えが投稿されず「調べます」で止まって見えた
    it('★ 短い答えでも捨てない', () => {
      expect(finalAlreadyDelivered('在庫は 3 台です。', ['いま調べています。少々お待ちください。'])).toBe(false);
      expect(finalAlreadyDelivered('はい、届いています。', ['確認します'])).toBe(false);
      expect(finalAlreadyDelivered('3 件です。', ['調べます', 'もう少しお待ちください'])).toBe(false);
    });

    it('★ 途中経過のあと、答えも自分で送って最後が締めの一言なら、今までどおり捨てる (2 通返さない)', () => {
      const answer = '読み取った内容は次のとおりです。\n' + '1 行目の文字起こし\n'.repeat(30);
      expect(finalAlreadyDelivered('部屋に投稿しました。', ['確認します', answer])).toBe(true);
    });

    it('★ 途中経過だけを送り、最後が「送りました」の締めなら捨てる (答えは別の形 = ファイルなどで届いている)', () => {
      expect(finalAlreadyDelivered('PDF を添付しました。', ['作成します。少々お待ちください。'], true)).toBe(true);
    });

    // ★ 改善ループ 153: 締めの語だけで決めると、短い本物の答えが捨てられた。ファイル・画像を実際に渡したときだけ締めとみなす
    it('★ 途中経過だけを送り、ファイルを渡していなければ、「送りました」を含む短い答えも投稿する', () => {
      expect(finalAlreadyDelivered('見積もりは山田さんが昨日送りました。', ['確認します'])).toBe(false);
      expect(finalAlreadyDelivered('営業部の部屋に投稿しました。', ['確認します'])).toBe(false);
      expect(finalAlreadyDelivered('PDF を添付しました。', ['作成します。少々お待ちください。'], false)).toBe(false);
    });

    it('★ 過去形の短い答えは途中経過ではない (自分で答えを送ったあとの「以上です。」は捨てる。2 通返さない)', () => {
      expect(finalAlreadyDelivered('以上です。', ['確認しました。在庫は 3 台です。'])).toBe(true);
      expect(finalAlreadyDelivered('回答は以上です。', ['調べたところ、納品は 12 月 10 日の予定です。'])).toBe(true);
      expect(finalAlreadyDelivered('以上です。', ['探しましたが、見つかりませんでした。'])).toBe(true);
    });

    it('★ 語の表に無かった途中経過の言い方 (時間をください・お知らせします) のあとの短い答えも投稿する', () => {
      expect(finalAlreadyDelivered('3 件です。', ['少し時間をください'])).toBe(false);
      expect(finalAlreadyDelivered('3 件です。', ['対応します。完了したらお知らせします'])).toBe(false);
    });

    // ★ 改善ループ 157: 語を「これからやる形」に絞った直しが、丁寧な言い方を表から漏らした (途中経過のあとの短い答えがまた捨てられた)
    it('★ 丁寧な言い方の途中経過のあとも、短い答えを投稿する', () => {
      for (const note of ['お調べします。', 'お調べいたします。', '確認しております。', '調べております。', '確認させていただきます。', 'お探しします。',
        '確認してきます。', '検索いたします。', 'チェックします。', '調べてみましょう。', '確認しました。少し時間がかかりそうです。']) {
        expect([note, finalAlreadyDelivered('在庫は3台です。', [note])]).toEqual([note, false]);
      }
    });

    it('★ 「お知らせします」で始まる短い答えは途中経過ではない (締めの一言を 2 通目に出さない)', () => {
      expect(finalAlreadyDelivered('以上です。', ['年末の休みをお知らせします。12/29〜1/3 です。'])).toBe(true);
    });

    it('★ ファイルを渡していても、中身が続く答えは投稿する (締めとみなすのは 1 文だけのとき)', () => {
      expect(finalAlreadyDelivered('画像を送りました。在庫は3台です。', ['確認します。'], true)).toBe(false);
      expect(finalAlreadyDelivered('PDF を添付しました。', ['確認します。'], true)).toBe(true);
    });

    it('isDeliveryToolCall: ファイル・画像を渡す道具の成功だけ', () => {
      expect(isDeliveryToolCall({ tool: 'send_file', status: 'completed' })).toBe(true);
      expect(isDeliveryToolCall({ tool: 'send_image' })).toBe(true);
      expect(isDeliveryToolCall({ tool: 'send_file', status: 'failed' })).toBe(false);
      expect(isDeliveryToolCall({ tool: 'send_message', status: 'completed' })).toBe(false);
      expect(isDeliveryToolCall(null)).toBe(false);
      // ★ 改善ループ 154: 断られた呼び出し (status は completed のまま、本文が「エラー」/ isError) は渡していない
      expect(isDeliveryToolCall({ tool: 'send_file', status: 'completed', result: { content: [{ type: 'text', text: 'エラー: この種類のファイルは渡せません' }] } as never })).toBe(false);
      expect(isDeliveryToolCall({ tool: 'send_file', status: 'completed', result: { isError: true, content: [] } as never })).toBe(false);
      expect(isDeliveryToolCall({ tool: 'send_file', status: 'completed', result: { content: [{ type: 'text', text: '{"message":{"id":"m1"}}' }] } as never })).toBe(true);
    });

    it('★ 途中経過のあとの長い答えは、中に「送りました」があっても捨てない (締めとみなすのは短い文だけ)', () => {
      const answer = '山田さんは昨日、見積もりをメールで送りました。内容は次のとおりです。' + 'あ'.repeat(100);
      expect(finalAlreadyDelivered(answer, ['確認します'])).toBe(false);
    });

    it('送った文が答えそのもの (途中経過の語を含まない・長い) なら、今までの決まりのまま', () => {
      const answer = '在庫は 3 台です。' + 'あ'.repeat(200);
      expect(finalAlreadyDelivered('以上です。', [answer])).toBe(true);
      // 「調べ」を含んでいても、長い文は答えとして扱う (途中経過は 80 字まで)
      expect(finalAlreadyDelivered('以上です。', ['調べた結果は次のとおりです。' + 'あ'.repeat(200)])).toBe(true);
    });
  });
});
