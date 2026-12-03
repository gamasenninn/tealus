/**
 * #354 エージェント指示の履歴 API
 *
 * GET /api/rooms/:id/prompts/history?targets=アシスタント,cc-tealus&limit=30
 *
 * 「登録ゼロ」で過去の指示を再利用するための読み取り専用 API。新テーブルは持たず
 * messages を読むだけ。cc project 一覧は agent-server 側にあり本体 server は知らない
 * ため、宛先リストは client から targets= で渡してもらいサーバ側で絞る。
 */
import request from 'supertest';
import { app } from '../../src/app.mts';
import { setupTestDb, cleanTestDb, closeTestDb, getTestPool } from '../helpers/db.mts';
import { createTestUser } from '../helpers/auth.mts';
import { postText } from '../helpers/postText.mts';

type TestUser = Awaited<ReturnType<typeof createTestUser>>;

const TARGETS = 'アシスタント,cc-tealus';

describe('Prompt History API', () => {
  let user1: TestUser, user2: TestUser, roomId: string, otherRoomId: string;

  beforeAll(async () => {
    await setupTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  beforeEach(async () => {
    await cleanTestDb();
    user1 = await createTestUser({ login_id: 'EMP001', display_name: '田中太郎' });
    user2 = await createTestUser({ login_id: 'EMP002', display_name: '鈴木花子' });

    const roomRes = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ name: 'テストルーム', member_ids: [user2.user.id] });
    roomId = roomRes.body.room.id;

    const otherRes = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ name: '別ルーム', member_ids: [] });
    otherRoomId = otherRes.body.room.id;
  });

  /** メッセージを投稿して id を返す */
  async function send(token: string, room: string, content: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await postText(room)
      .set('Authorization', `Bearer ${token}`)
      .send({ content, ...extra });
    return res.body.message.id;
  }

  /** 並び順テスト用に created_at を決定的に固定する (now() の同一 μ秒衝突を避ける) */
  async function setCreatedAt(messageId: string, iso: string): Promise<void> {
    await getTestPool().query('UPDATE messages SET created_at = $1 WHERE id = $2', [iso, messageId]);
  }

  function get(token: string, room: string, query = `targets=${encodeURIComponent(TARGETS)}`) {
    return request(app)
      .get(`/api/rooms/${room}/prompts/history?${query}`)
      .set('Authorization', `Bearer ${token}`);
  }

  // ============================================
  // 基本
  // ============================================
  describe('抽出', () => {
    it('自分の @アシスタント 宛メッセージを返す', async () => {
      await send(user1.token, roomId, '@アシスタント 直近24hをまとめて');

      const res = await get(user1.token, roomId);

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].target).toBe('アシスタント');
      expect(res.body.items[0].body).toBe('直近24hをまとめて');
      // 表示 = 挿入される文字列。content は宛先込みの全文をそのまま返す
      expect(res.body.items[0].content).toBe('@アシスタント 直近24hをまとめて');
    });

    it('@cc-* 宛メッセージも返す', async () => {
      await send(user1.token, roomId, '@cc-tealus tsc --noEmit を通して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].target).toBe('cc-tealus');
      expect(res.body.items[0].body).toBe('tsc --noEmit を通して');
    });

    it('targets に無い宛先 (人間へのメンション) は返さない', async () => {
      await send(user1.token, roomId, '@鈴木花子 これ見ておいて');
      await send(user1.token, roomId, '@アシスタント 要約して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].target).toBe('アシスタント');
    });

    it('メンションで始まらないメッセージは返さない', async () => {
      await send(user1.token, roomId, 'おはようございます');
      await send(user1.token, roomId, 'これは @アシスタント への依頼ではない');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(0);
    });

    it('宛先のみで本文が無いものは返さない (指示として再利用できないため)', async () => {
      await send(user1.token, roomId, '@アシスタント');
      await send(user1.token, roomId, '@アシスタント   ');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(0);
    });

    it('他人のメッセージは返さない', async () => {
      await send(user2.token, roomId, '@アシスタント 鈴木さんの指示');
      await send(user1.token, roomId, '@アシスタント 田中の指示');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].body).toBe('田中の指示');
    });

    it('他ルームのメッセージは返さない (このルームのみ)', async () => {
      await send(user1.token, otherRoomId, '@アシスタント 別ルームの指示');
      await send(user1.token, roomId, '@アシスタント このルームの指示');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].body).toBe('このルームの指示');
    });

    // #354 実データ調査で判明: organon/kairos のフォーム回答は 1 日 1-2 件出て各 200-400 字。
    // 混ざると履歴パネルの上半分が一回きりの回答文で埋まり、実際に再利用したい定型
    // (「朝のバッチを回そう」等) が押し下げられる。
    //
    // 現状これらが漏れていないのは buildAnswerText (client/src/utils/parseForm.ts) が
    // 宛先を単独行に置く = メンション直後が改行、という偶然に依っている。組み立てが
    // スペース区切りに変わった瞬間に漏れ出すので、意図として固定する。
    //
    // 「フォーム回答」の定義は hasUserAnsweredForm と揃える:
    // reply_to がフォーム、かつ本文に 【回答】 を含む。
    describe('フォーム回答', () => {
      /**
       * フォーム本体を置いて id を返す。
       * ★ 2026-10-02 から人の口 (REST) はフォームを作れない (フォームはボットだけが作る、services/messageTypes.mts)。
       *   ここでは「フォームがある」状態だけが要るので DB に直接置く (送り手は今までどおり token の人)
       */
      async function sendForm(token: string, room: string): Promise<string> {
        const who = token === user1.token ? user1.user.id : user2.user.id;
        return (await getTestPool().query<{ id: string }>(
          `INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, $3, 'form') RETURNING id`,
          [room, who, '📋 Day80 Q0\n\n```tealus-form\n{"version":1}\n```'])).rows[0].id;
      }

      it('宛先が単独行のフォーム回答は返さない (現行の buildAnswerText 形式)', async () => {
        const formId = await sendForm(user1.token, roomId);
        await send(user1.token, roomId, '@アシスタント\n\n【回答】Day80 Q0\n設問1: はい', { reply_to: formId });

        const res = await get(user1.token, roomId);

        expect(res.body.items).toHaveLength(0);
      });

      it('宛先がスペース区切りでもフォーム回答は返さない (組み立てが変わっても漏れない)', async () => {
        const formId = await sendForm(user1.token, roomId);
        await send(user1.token, roomId, '@アシスタント 【回答】Day80 Q0\n設問1: はい', { reply_to: formId });

        const res = await get(user1.token, roomId);

        expect(res.body.items).toHaveLength(0);
      });

      it('フォーム回答は target_counts にも数えない', async () => {
        const formId = await sendForm(user1.token, roomId);
        await send(user1.token, roomId, '@アシスタント 【回答】Day80 Q0\n設問1: はい', { reply_to: formId });

        const res = await get(user1.token, roomId);

        expect(res.body.target_counts).toEqual({});
      });

      it('フォームへのコメント返信で出した指示は返す (回答ではないため)', async () => {
        const formId = await sendForm(user1.token, roomId);
        await send(user1.token, roomId, '@アシスタント このフォームを作り直して', { reply_to: formId });

        const res = await get(user1.token, roomId);

        expect(res.body.items).toHaveLength(1);
        expect(res.body.items[0].body).toBe('このフォームを作り直して');
      });

      it('フォーム以外への返信は 【回答】 を含んでいても返す (誤爆させない)', async () => {
        const target = await send(user1.token, roomId, '普通のメッセージ');
        await send(user1.token, roomId, '@アシスタント 【回答】と書いてあるだけの普通の指示', { reply_to: target });

        const res = await get(user1.token, roomId);

        expect(res.body.items).toHaveLength(1);
      });

      it('返信でない通常の指示は当然返す', async () => {
        await send(user1.token, roomId, '@アシスタント 朝のバッチを回そう');

        const res = await get(user1.token, roomId);

        expect(res.body.items).toHaveLength(1);
      });
    });

    it('削除済みメッセージは返さない', async () => {
      const id = await send(user1.token, roomId, '@アシスタント 消した指示');
      await request(app)
        .delete(`/api/rooms/${roomId}/messages/${id}`)
        .set('Authorization', `Bearer ${user1.token}`);

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(0);
    });
  });

  // ============================================
  // 重複除去
  // ============================================
  describe('重複除去', () => {
    it('同じ文面は最新の1件にまとめる', async () => {
      const older = await send(user1.token, roomId, '@アシスタント 要約して');
      const newer = await send(user1.token, roomId, '@アシスタント 要約して');
      await setCreatedAt(older, '2026-07-01T00:00:00Z');
      await setCreatedAt(newer, '2026-07-02T00:00:00Z');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].message_id).toBe(newer);
    });

    it('前後の空白と連続空白の違いは同一文面とみなす', async () => {
      await send(user1.token, roomId, '@アシスタント 要約して');
      await send(user1.token, roomId, '@アシスタント  要約して  ');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
    });

    it('宛先が違えば別扱いにする', async () => {
      await send(user1.token, roomId, '@アシスタント 要約して');
      await send(user1.token, roomId, '@cc-tealus 要約して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(2);
    });
  });

  // ============================================
  // プレースホルダ (#358)
  // ============================================
  // 「挿入時に最初の数字を選択する」は推測なので外れる (2026年7月 の 2026 を選んでしまう)。
  // 履歴の中で実際に変動した位置だけを穴にする。これは重複除去の緩和と同じ仕組みの表と裏で、
  // 数字を無視した骨格で統合したとき、まとまった理由 = 変動した位置がそのまま穴になる。
  describe('プレースホルダ', () => {
    /** items[i] の穴が指す実際の文字列 */
    function holeTexts(item: { content: string; holes: Array<{ start: number; end: number }> }): string[] {
      return item.holes.map(h => item.content.slice(h.start, h.end));
    }

    it('数字だけが違う指示は1件にまとまる', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像4枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像7枚でDB投入して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
    });

    it('まとめた代表は最新の1件 (= 最後に使った値が入る)', async () => {
      const a = await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      const b = await send(user1.token, roomId, '@アシスタント 直近の画像4枚でDB投入して');
      await setCreatedAt(a, '2026-07-01T00:00:00Z');
      await setCreatedAt(b, '2026-07-02T00:00:00Z');

      const res = await get(user1.token, roomId);

      expect(res.body.items[0].content).toBe('@アシスタント 直近の画像4枚でDB投入して');
    });

    it('変動した位置を穴として返す', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像4枚でDB投入して');

      const res = await get(user1.token, roomId);

      expect(holeTexts(res.body.items[0])).toEqual(['4']);
    });

    it('穴の位置は content 上のオフセット (client がそのまま選択できる)', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像12枚でDB投入して');

      const res = await get(user1.token, roomId);
      const item = res.body.items[0];

      expect(item.content.slice(item.holes[0].start, item.holes[0].end)).toBe('12');
    });

    it('★ 変動していない数字は穴にしない (これを外すと 2026年 を壊す)', async () => {
      await send(user1.token, roomId, '@アシスタント 2026年7月の買取金額を集計して');
      await send(user1.token, roomId, '@アシスタント 2026年7月の買取金額を集計して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].holes).toEqual([]);
    });

    it('★ 同じ骨格で一部の数字だけが変動するとき、変動した方だけを穴にする', async () => {
      await send(user1.token, roomId, '@アシスタント 2026年7月の買取金額を集計して');
      await send(user1.token, roomId, '@アシスタント 2026年8月の買取金額を集計して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(holeTexts(res.body.items[0])).toEqual(['8']); // 2026 は動いていないので穴にしない
    });

    it('一度しか使っていない指示は穴を持たない (変動の証拠がない)', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像4枚でDB投入して');

      const res = await get(user1.token, roomId);

      expect(res.body.items[0].holes).toEqual([]);
    });

    it('数字を含まない指示は穴を持たない', async () => {
      await send(user1.token, roomId, '@アシスタント 朝のバッチを回そう');

      const res = await get(user1.token, roomId);

      expect(res.body.items[0].holes).toEqual([]);
    });

    it('数字の個数が違えば別の指示として扱う', async () => {
      await send(user1.token, roomId, '@アシスタント 画像1枚を処理して');
      await send(user1.token, roomId, '@アシスタント 画像1枚と動画2本を処理して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(2);
    });

    it('宛先が違えば統合しない', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      await send(user1.token, roomId, '@cc-tealus 直近の画像4枚でDB投入して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(2);
      expect(res.body.items.every((i: { holes: unknown[] }) => i.holes.length === 0)).toBe(true);
    });

    it('穴は宛先メンションの中には作らない', async () => {
      // 宛先に数字が含まれていても本文側だけを見る
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像4枚でDB投入して');

      const res = await get(user1.token, roomId);
      const item = res.body.items[0];

      expect(item.holes[0].start).toBeGreaterThan('@アシスタント'.length);
    });

    it('穴が複数あるときは変動した分だけ返す', async () => {
      await send(user1.token, roomId, '@アシスタント 画像1枚と動画2本を処理して');
      await send(user1.token, roomId, '@アシスタント 画像3枚と動画5本を処理して');

      const res = await get(user1.token, roomId);

      expect(holeTexts(res.body.items[0])).toEqual(['3', '5']);
    });

    it('統合しても target_counts は実際の使用回数のまま', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像4枚でDB投入して');
      await send(user1.token, roomId, '@アシスタント 直近の画像7枚でDB投入して');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.target_counts).toEqual({ 'アシスタント': 3 });
    });
  });

  // ============================================
  // 並び順・件数
  // ============================================
  describe('並び順と件数', () => {
    it('新しい順で返す (表示側で反転する既存の messages API と同じ約束)', async () => {
      const a = await send(user1.token, roomId, '@アシスタント 古い指示');
      const b = await send(user1.token, roomId, '@アシスタント 中くらいの指示');
      const c = await send(user1.token, roomId, '@アシスタント 新しい指示');
      await setCreatedAt(a, '2026-07-01T00:00:00Z');
      await setCreatedAt(b, '2026-07-02T00:00:00Z');
      await setCreatedAt(c, '2026-07-03T00:00:00Z');

      const res = await get(user1.token, roomId);

      expect(res.body.items.map((i: { body: string }) => i.body)).toEqual([
        '新しい指示', '中くらいの指示', '古い指示',
      ]);
    });

    it('limit で件数を絞れる', async () => {
      // #358: 数字だけが違う文面は 1 件に統合されるので、題材は骨格から別物にする
      const a = await send(user1.token, roomId, '@アシスタント 要約して');
      const b = await send(user1.token, roomId, '@アシスタント 翻訳して');
      const c = await send(user1.token, roomId, '@アシスタント 清書して');
      await setCreatedAt(a, '2026-07-01T00:00:00Z');
      await setCreatedAt(b, '2026-07-02T00:00:00Z');
      await setCreatedAt(c, '2026-07-03T00:00:00Z');

      const res = await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&limit=2`);

      expect(res.body.items).toHaveLength(2);
      expect(res.body.items[0].body).toBe('清書して');
    });
  });

  // ============================================
  // ★ 絞り込み q (改善ループ 37)
  // 以前は画面が「返ってきた 30 件の中」だけを文字で絞っていたので、31 本目以降・200 件より前の指示は
  // 打って探しても無いように見えた (11-02 の業務メモ/小野さん: 286 本、200 件は 06-07 まで)
  // ============================================
  describe('絞り込み q', () => {
    it('★ q を渡すと、その文字を含む指示だけを、件数の窓 (200 件) より前からも探す', async () => {
      const old = await send(user1.token, roomId, '@アシスタント 古い棚卸しの手順');
      await setCreatedAt(old, '2026-01-01T00:00:00Z');
      for (let i = 0; i < 200; i++) await getTestPool().query(
        `INSERT INTO messages (room_id, sender_id, content, type) VALUES ($1, $2, $3, 'text')`,
        [roomId, user1.user.id, `@アシスタント 別の指示 その${'あ'.repeat(i % 7)}${String.fromCharCode(0x4e00 + i)}`],
      );

      const plain = await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&limit=100`);
      expect(plain.body.items.some((i: { body: string }) => i.body.includes('棚卸し'))).toBe(false);

      const res = await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&q=${encodeURIComponent('棚卸')}`);
      expect(res.body.items.map((i: { body: string }) => i.body)).toEqual(['古い棚卸しの手順']);
    });

    it('q は大文字・小文字を区別しない。% や _ を wildcard として扱わない', async () => {
      await send(user1.token, roomId, '@アシスタント PDF を要約');
      await send(user1.token, roomId, '@アシスタント 100% にして');
      await send(user1.token, roomId, '@アシスタント 1000 にして');
      expect((await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&q=pdf`)).body.items).toHaveLength(1);
      expect((await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&q=${encodeURIComponent('0%')}`)).body.items
        .map((i: { body: string }) => i.body)).toEqual(['100% にして']);
    });

    it('★ 絞り込んでも、変わる数字 (穴) は絞らない履歴から作る (改善ループ 38。絞ると 1 件だけ残り穴が消えていた)', async () => {
      await send(user1.token, roomId, '@アシスタント 直近の画像1枚で出品票を作って');
      await send(user1.token, roomId, '@アシスタント 直近の画像4枚で出品票を作って');
      const res = await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&q=${encodeURIComponent('4枚')}`);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].holes).toHaveLength(1);
    });

    it('★ q があっても target_counts は絞らない (打つたびに宛先チップの並びが動かない)', async () => {
      await send(user1.token, roomId, '@アシスタント 指示1');
      await send(user1.token, roomId, '@cc-tealus 別の話');
      const res = await get(user1.token, roomId, `targets=${encodeURIComponent(TARGETS)}&q=${encodeURIComponent('指示')}`);
      expect(res.body.target_counts).toEqual({ アシスタント: 1, 'cc-tealus': 1 });
    });
  });

  // ============================================
  // 宛先チップの並び (頻度順)
  // ============================================
  describe('target_counts', () => {
    it('宛先ごとの使用回数を返す (チップ列を頻度順に並べるため)', async () => {
      await send(user1.token, roomId, '@アシスタント 指示1');
      await send(user1.token, roomId, '@アシスタント 指示2');
      await send(user1.token, roomId, '@cc-tealus 指示3');

      const res = await get(user1.token, roomId);

      expect(res.body.target_counts).toEqual({ 'アシスタント': 2, 'cc-tealus': 1 });
    });

    it('回数は重複除去前で数える (同じ指示を繰り返すほどよく使う宛先)', async () => {
      await send(user1.token, roomId, '@アシスタント 要約して');
      await send(user1.token, roomId, '@アシスタント 要約して');
      await send(user1.token, roomId, '@cc-tealus ビルドして');

      const res = await get(user1.token, roomId);

      expect(res.body.items).toHaveLength(2);
      expect(res.body.target_counts).toEqual({ 'アシスタント': 2, 'cc-tealus': 1 });
    });

    it('一度も使っていない宛先は含めない (client 側の宛先一覧と突き合わせる)', async () => {
      await send(user1.token, roomId, '@アシスタント 指示1');

      const res = await get(user1.token, roomId);

      expect(res.body.target_counts).toEqual({ 'アシスタント': 1 });
    });
  });

  // ============================================
  // 入力検証・アクセス制御
  // ============================================
  describe('検証とアクセス制御', () => {
    it('targets 未指定は 400', async () => {
      const res = await get(user1.token, roomId, '');
      expect(res.status).toBe(400);
    });

    it('targets が空文字は 400', async () => {
      const res = await get(user1.token, roomId, 'targets=');
      expect(res.status).toBe(400);
    });

    it('非メンバーは 403', async () => {
      const res = await get(user2.token, otherRoomId);
      expect(res.status).toBe(403);
    });

    it('未認証は 401', async () => {
      const res = await request(app)
        .get(`/api/rooms/${roomId}/prompts/history?targets=${encodeURIComponent(TARGETS)}`);
      expect(res.status).toBe(401);
    });

    it('宛先名に LIKE のワイルドカードが含まれても素の文字列として扱う', async () => {
      await send(user1.token, roomId, '@アシスタント 要約して');

      // '%' が任意文字列として効いてしまうと上の1件が漏れる
      const res = await get(user1.token, roomId, `targets=${encodeURIComponent('%')}`);

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(0);
    });
  });

  // ============================================
  // ☆ で固定 (2026-11-01 利用者判断、docs/02 prompt_pins)
  // ★ 毎回違う文を送る部屋では、30 件より古い大事な指示が押し出されていた
  // ============================================
  describe('☆ で固定 (prompt_pins)', () => {
    const pin = (token: string, room: string, content: string) =>
      request(app).post(`/api/rooms/${room}/prompts/pins`).set('Authorization', `Bearer ${token}`).send({ content });
    const unpin = (token: string, room: string, content: string) =>
      request(app).delete(`/api/rooms/${room}/prompts/pins`).set('Authorization', `Bearer ${token}`).send({ content });

    it('★★ 固定した指示は、30 件より古くなっても pinned に出る', async () => {
      const old = await send(user1.token, roomId, '@アシスタント 大事な古い指示');
      await setCreatedAt(old, '2026-01-01T00:00:00Z');
      expect((await pin(user1.token, roomId, '@アシスタント 大事な古い指示')).status).toBe(200);
      const kana = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめも';
      for (let i = 0; i < 35; i++) await send(user1.token, roomId, `@アシスタント 毎回違う指示 ${kana[i]}`);
      const res = await get(user1.token, roomId);
      expect(res.status).toBe(200);
      expect(res.body.pinned.map((p: { content: string }) => p.content)).toEqual(['@アシスタント 大事な古い指示']);
      expect(res.body.pinned[0]).toEqual(expect.objectContaining({ target: 'アシスタント', body: '大事な古い指示', pinned: true }));
      expect(res.body.items.map((i: { content: string }) => i.content)).not.toContain('@アシスタント 大事な古い指示');
    });

    it('★ 固定したものは「最近の指示」に二重に出ない', async () => {
      await send(user1.token, roomId, '@アシスタント 朝のバッチを回そう');
      await pin(user1.token, roomId, '@アシスタント 朝のバッチを回そう');
      const res = await get(user1.token, roomId);
      expect(res.body.pinned).toHaveLength(1);
      expect(res.body.items).toHaveLength(0);
    });

    it('★ 外したら pinned から消える。付け直しても 1 本', async () => {
      await pin(user1.token, roomId, '@アシスタント A');
      await pin(user1.token, roomId, '@アシスタント A');
      expect((await get(user1.token, roomId)).body.pinned).toHaveLength(1);
      expect((await unpin(user1.token, roomId, '@アシスタント A')).status).toBe(200);
      expect((await get(user1.token, roomId)).body.pinned).toHaveLength(0);
    });

    it('★ 自分の ☆ だけ。別の人・別の部屋には出ない', async () => {
      await pin(user1.token, roomId, '@アシスタント 私の');
      expect((await get(user2.token, roomId)).body.pinned).toHaveLength(0);
      expect((await get(user1.token, otherRoomId)).body.pinned).toHaveLength(0);
    });

    it('今の宛先に無いものは出さない (宛先の一覧から外れた班など)', async () => {
      await pin(user1.token, roomId, '@cc-old 前の班への指示');
      expect((await get(user1.token, roomId)).body.pinned).toHaveLength(0);
    });

    it('メンバーでない部屋には付けられない', async () => {
      expect((await pin(user2.token, otherRoomId, '@アシスタント x')).status).toBe(403);
    });

    it('空・宛先で始まらない・長すぎる本文は断る', async () => {
      expect((await pin(user1.token, roomId, '')).status).toBe(400);
      expect((await pin(user1.token, roomId, '宛先なし')).status).toBe(400);
      expect((await pin(user1.token, roomId, '@アシスタント ' + 'あ'.repeat(5000))).status).toBe(400);
    });

    it('★ 1 人 1 部屋 50 本まで', async () => {
      for (let i = 0; i < 50; i++) expect((await pin(user1.token, roomId, `@アシスタント 指示${i}`)).status).toBe(200);
      expect((await pin(user1.token, roomId, '@アシスタント 51 本目')).status).toBe(400);
    });
  });
});
