/**
 * Router テスト
 */

// OpenAI をモック
jest.mock('@openai/agents', () => ({}));
// ESM では import が巻き上げられ、SUT (router/index.mts) がモジュール読込時に `new OpenAI()` を
// 実行するため、外側 const を factory から参照すると TDZ になる。factory 内で mock を生成し
// コンストラクタに __mockCreate として公開、import 後に取り出す。
jest.mock('openai', () => {
  const mockCreateFn = jest.fn();
  const MockOpenAI = jest.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreateFn } },
  }));
  (MockOpenAI as unknown as { __mockCreate: jest.Mock }).__mockCreate = mockCreateFn;
  return MockOpenAI;
});

jest.mock('../../src/lib/logger.mts', () => ({ logger: {
  info: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
  error: jest.fn(),
} }));

jest.mock('../../src/config.mts', () => {
  // getter/setter で定義する: swc の CJS interop は namespace import 時にプロパティを
  // 複製するが getter 記述子は保持されるため、テストからの書き換えが本体に届く
  const state: Record<string, unknown> = {
    AGENT_ROUTER_MODEL: 'gpt-5.4-mini',
    OPENAI_API_KEY: 'test-key',
    DEEP_AVAILABLE: true,  // 既存テスト互換: claude CLI が常時あると見なす
  };
  const m: Record<string, unknown> = {};
  for (const k of Object.keys(state)) {
    Object.defineProperty(m, k, { enumerable: true, get: () => state[k], set: (v) => { state[k] = v; } });
  }
  return m;
});

import OpenAI from 'openai';
const mockCreate = (OpenAI as unknown as { __mockCreate: jest.Mock }).__mockCreate;
import * as configModule from '../../src/config.mts';
// namespace import は TS 上 readonly。mutation 用に mutable 型へ境界キャスト
// (runtime は mock の setter 経由で本体 state に届く = 上記 getter/setter パターン)
const config = configModule as unknown as { DEEP_AVAILABLE: boolean };
import { classifyByRules, classifyByLLM, route, applyDeepAvailability, stripLeadingMentions } from '../../src/router/index.mts';

describe('Router', () => {

  describe('classifyByRules（第1段: ルールベース）', () => {
    test('/deep コマンドは Deep に振り分け', () => {
      const result = classifyByRules('/deep このコードをレビューして')!;
      expect(result.tier).toBe('deep');
      expect(result.prompt).toBe('このコードをレビューして');
    });

    test('/light コマンドは Light に振り分け', () => {
      const result = classifyByRules('/light 在庫を確認して')!;
      expect(result.tier).toBe('light');
      expect(result.prompt).toBe('在庫を確認して');
    });

    test('挨拶パターンは Router 直接応答', () => {
      const greetings = ['こんにちは', 'おはよう', 'こんばんは', 'おつかれさま', 'ありがとう'];
      for (const g of greetings) {
        const result = classifyByRules(g)!;
        expect(result.tier).toBe('router');
        expect(result.response).toBeTruthy();
      }
    });

    test.each([
      'お疲れ様です！', 'おはようございます。', 'ありがとうございます', 'ありがとうございました！', 'お疲れさまでした〜', 'こんにちは ',
    ])('あいさつだけの文は語尾や記号が付いていても Router 直接応答: %s', (text) => {
      expect(classifyByRules(text)!.tier).toBe('router');
    });

    test.each([
      'お疲れ様です。昨日の売上を教えて',
      'おはようございます、在庫を調べて',
      'ありがとう、ついでに来週の予定も教えて',
      '@アシスタント こんにちは。この部屋の今日の話をまとめて',
      'おつかれさまです\n山田さんの電話番号わかりますか',
    ])('★ あいさつで始まる依頼は定型のあいさつで終わらせない (2026-12-04 監査 2。先頭一致だけで見て、後ろの依頼を捨てていた): %s', (text) => {
      const result = classifyByRules(text);
      expect(result?.tier).not.toBe('router');
    });

    test.each([
      '商品コード 123 の在庫は？',
      'QRコードを作って',
      '郵便番号と顧客コードを教えて',
      '設計事務所の電話番号を教えて',
      'お客様のレビューを見て',
      '実装済みの機能はどれ？',
      'SPRING セールの件',
    ])('★ 語の一部が Deep の語に当たるだけの依頼は、規則では Deep にしない (2026-12-04 監査 8): %s', (text) => {
      expect(classifyByRules(text)?.tier).not.toBe('deep');
    });

    test.each([
      'このコードをレビューして',
      'このコードを直して',
      'ソースコードを書いて',
      'この関数を実装して',
      'PR を作って',
      '新しい画面を設計して',
      'プルリクエストを見て',
    ])('プログラムの仕事は今までどおり Deep: %s', (text) => {
      expect(classifyByRules(text)!.tier).toBe('deep');
    });

    test('Deep キーワードを含む場合は Deep ヒント', () => {
      const result = classifyByRules('このコードをリファクタリングして')!;
      expect(result.tier).toBe('deep');
    });

    test.each([
      '@アシスタント この2つの動画から議事録を作成して',
      '@アシスタント 本日のトランシーバーの履歴を読んで時間ごとに一覧にして整理して',
      '先週の営業報告をまとめて',
      'この記事を要約して',
    ])('★ #567 部屋の履歴や動画から議事録・一覧・要約・まとめを作る依頼は light (以前は LLM が Deep に回し、利用者が /light で出し直した): %s', (text) => {
      expect(classifyByRules(text)!.tier).toBe('light');
    });

    test.each([
      'バスケットのLINEスタンプ作りたい画像作ってほしい',
      '@アシスタント 猫のイラストを描いて',
      'ロゴの画像を生成して',
      'アイコンを10個作って',
    ])('★ #645 画像を作る依頼は light (Deep の内蔵の画像生成は全部作ってから投稿し、8 分で切れて 0 枚だった): %s', (text) => {
      expect(classifyByRules(text)!.tier).toBe('light');
    });

    test('#645 画像を作る依頼でも /deep を明示すれば Deep', () => {
      expect(classifyByRules('/deep 画像を作って')!.tier).toBe('deep');
    });

    test('#645 画像の話でも作る依頼でなければ規則に当たらない', () => {
      expect(classifyByRules('この画像は何ですか')).toBeNull();
    });

    test('Deep キーワードだけの依頼は今までどおり Deep (light の規則に当たらない)', () => {
      expect(classifyByRules('このコードをレビューして')!.tier).toBe('deep');
    });

    test('判定不能は null を返す', () => {
      const result = classifyByRules('来月の売上はどうなりそう？')!;
      expect(result).toBeNull();
    });
  });

  describe('classifyByLLM（第2段: LLM分類）', () => {
    beforeEach(() => {
      mockCreate.mockReset();
    });

    test('LLMが light を返したら Light に振り分け', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { content: 'light' } }],
      });

      const result = (await classifyByLLM('在庫を教えて'))!;
      expect(result.tier).toBe('light');
    });

    test('LLMが deep を返したら Deep に振り分け', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { content: 'deep' } }],
      });

      const result = (await classifyByLLM('月次レポートをまとめて分析して'))!;
      expect(result.tier).toBe('deep');
    });

    // 2026-12-07 サポート班から: temperature を受け付けないモデル (gpt-5.5 など) を選ぶと毎回 400 で、振り分けが効かず全部 Light になっていた
    test('★ temperature を断るモデルでは、temperature を外してやり直す (次からは最初から付けない)', async () => {
      mockCreate.mockRejectedValueOnce(new Error("400 Unsupported value: 'temperature' does not support 0 with this model."));
      mockCreate.mockResolvedValue({ choices: [{ message: { content: 'deep' } }] });

      const result = (await classifyByLLM('月次レポートをまとめて分析して'))!;
      expect(result.tier).toBe('deep');
      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(mockCreate.mock.calls[0][0]).toHaveProperty('temperature', 0);
      expect(mockCreate.mock.calls[1][0]).not.toHaveProperty('temperature');

      await classifyByLLM('もう 1 件');
      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(mockCreate.mock.calls[2][0]).not.toHaveProperty('temperature');
    });

    test('LLM呼び出し失敗時は Light にフォールバック', async () => {
      mockCreate.mockRejectedValueOnce(new Error('API error'));

      const result = (await classifyByLLM('何かの質問'))!;
      expect(result.tier).toBe('light');
    });
  });

  describe('route（統合ルーティング）', () => {
    beforeEach(() => {
      mockCreate.mockReset();
      config.DEEP_AVAILABLE = true;
    });

    test('ルールベースで判定できたらLLMを呼ばない', async () => {
      const result = (await route('こんにちは'))!;
      expect(result.tier).toBe('router');
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test('ルールベースで判定不能ならLLMを呼ぶ', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { content: 'light' } }],
      });

      const result = (await route('来月の売上予測を教えて'))!;
      expect(result.tier).toBe('light');
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });
  });

  describe('Deep availability — DEEP_AVAILABLE=false', () => {
    beforeEach(() => {
      mockCreate.mockReset();
      config.DEEP_AVAILABLE = false;
    });

    afterAll(() => {
      config.DEEP_AVAILABLE = true;
    });

    test('/deep 明示指定 → tier=unavailable（dispatcher が説明メッセージを返す想定）', async () => {
      const result = (await route('/deep このコードをレビューして'))!;
      expect(result.tier).toBe('unavailable');
      expect(result.prompt).toBe('このコードをレビューして');
    });

    test('DEEP_KEYWORDS マッチ → tier=light（silent fallback）', async () => {
      const result = (await route('このコードをリファクタリングして'))!;
      expect(result.tier).toBe('light');
    });

    test('LLM が deep を返す → tier=light（silent fallback）', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { content: 'deep' } }],
      });

      const result = (await route('月次レポートをまとめて分析して'))!;
      expect(result.tier).toBe('light');
    });

    test('Light の通常ケース → 影響なし', async () => {
      const result = (await route('/light 在庫を確認'))!;
      expect(result.tier).toBe('light');
      expect(result.prompt).toBe('在庫を確認');
    });

    test('挨拶パターンも影響なし（router 直接応答）', async () => {
      const result = (await route('こんにちは'))!;
      expect(result.tier).toBe('router');
    });
  });

  // ===========================================================
  // 標準 routing pattern 検証 template (5/8、#258 follow-up の経験を template 化)
  //
  // 背景: 5/7 dogfood で `/light2` を追加した時、DM (mention 不要) でしか test
  //   していなかったため group room (`@bot /light2 ...`) で v1 落ちする bug が
  //   発覚。新しい slash command を追加する時は (1) DM (2) group + mention
  //   (3) 複数 mention の 3 pattern を全部 cover する事で再発防止。
  //
  // 使い方: 新 command を追加したら下の COMMANDS 配列に entry 1 行追加するだけ。
  //   それで 3 pattern × N command の test が自動生成される。
  // ===========================================================
  describe('標準 routing pattern (commands × 3 pattern matrix)', () => {
    beforeEach(() => {
      mockCreate.mockReset();
      config.DEEP_AVAILABLE = true;
    });

    const COMMANDS = [
      { name: '/deep', tier: 'deep', samplePrompt: 'コードをレビュー' },
      { name: '/light', tier: 'light', samplePrompt: '在庫を確認' },
      { name: '/light2', tier: 'light', samplePrompt: 'PDFを要約' },   // ★ 12-04 見直し B-8: /light2 は /light の別名 (打つ習慣の人のため名前だけ残す)
    ];

    for (const { name, tier, samplePrompt } of COMMANDS) {
      describe(`${name} → ${tier}`, () => {
        test('(1) DM (mention なし) で振り分け', () => {
          const result = classifyByRules(`${name} ${samplePrompt}`)!;
          expect(result.tier).toBe(tier);
          expect(result.prompt).toBe(samplePrompt);
        });

        test('(2) group room (@bot mention 付き) で振り分け', () => {
          const result = classifyByRules(`@アシスタント ${name} ${samplePrompt}`)!;
          expect(result.tier).toBe(tier);
          expect(result.prompt).toBe(samplePrompt);
        });

        test('(3) 複数 mention でも振り分け', () => {
          const result = classifyByRules(`@user1 @bot ${name} ${samplePrompt}`)!;
          expect(result.tier).toBe(tier);
          expect(result.prompt).toBe(samplePrompt);
        });
      });
    }
  });

  describe('mention 付き入力 (group room、#258 follow-up)', () => {
    beforeEach(() => {
      mockCreate.mockReset();
      config.DEEP_AVAILABLE = true;
    });

    test('stripLeadingMentions: 単一 mention を除去', () => {
      expect(stripLeadingMentions('@アシスタント hello')).toBe('hello');
    });

    test('stripLeadingMentions: 複数 mention を除去', () => {
      expect(stripLeadingMentions('@user1 @bot /deep refactor')).toBe('/deep refactor');
    });

    test('stripLeadingMentions: mention なしは無加工', () => {
      expect(stripLeadingMentions('普通のメッセージ')).toBe('普通のメッセージ');
    });

    test('stripLeadingMentions: 文中の @ は除去しない', () => {
      expect(stripLeadingMentions('text with @mention inside')).toBe('text with @mention inside');
    });

    test('mention 付き /light2 は /light と同じ (12-04 から別名)', () => {
      const result = classifyByRules('@アシスタント /light2 PDFを要約')!;
      expect(result.tier).toBe('light');
      expect(result.prompt).toBe('PDFを要約');
    });

    test('mention 付き /deep を deep に振り分け', () => {
      const result = classifyByRules('@cc-tealus /deep このコードをレビュー')!;
      expect(result.tier).toBe('deep');
      expect(result.prompt).toBe('このコードをレビュー');
    });

    test('mention 付き /light を light に振り分け', () => {
      const result = classifyByRules('@アシスタント /light 在庫を確認')!;
      expect(result.tier).toBe('light');
      expect(result.prompt).toBe('在庫を確認');
    });

    test('複数 mention でも prefix 検出', () => {
      const result = classifyByRules('@user1 @bot /light2 hello')!;
      expect(result.tier).toBe('light');
      expect(result.prompt).toBe('hello');
    });

    test('mention 付き greeting も router 直接応答', () => {
      const result = classifyByRules('@アシスタント こんにちは')!;
      expect(result.tier).toBe('router');
      expect(result.response).toBeTruthy();
    });

    test('mention 付き DEEP_KEYWORD も deep ヒント', () => {
      const result = classifyByRules('@アシスタント このコードをリファクタリングして')!;
      expect(result.tier).toBe('deep');
    });

    test('mention 付き /deep が DEEP_AVAILABLE=false で unavailable に変換', async () => {
      config.DEEP_AVAILABLE = false;
      try {
        const result = (await route('@アシスタント /deep refactor'))!;
        expect(result.tier).toBe('unavailable');
        expect(result.prompt).toBe('refactor');
      } finally {
        config.DEEP_AVAILABLE = true;
      }
    });

    test('mention 付き未知入力は LLM に stripped content を渡す', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { content: 'light' } }],
      });
      const result = (await route('@アシスタント 来月の売上予測を教えて'))!;
      expect(result.tier).toBe('light');
      expect(mockCreate).toHaveBeenCalledTimes(1);
      // LLM に渡された content は mention 除去済
      const callArg = mockCreate.mock.calls[0][0];
      const userMsg = callArg.messages.find((m: { role: string; content: string }) => m.role === 'user');
      expect(userMsg.content).toBe('来月の売上予測を教えて');
    });
  });

  describe('applyDeepAvailability ヘルパー単体', () => {
    afterEach(() => {
      config.DEEP_AVAILABLE = true;
    });

    test('DEEP_AVAILABLE=true: deep tier をそのまま返す', () => {
      config.DEEP_AVAILABLE = true;
      const r = applyDeepAvailability({ tier: 'deep', prompt: 'x' }, true);
      expect(r.tier).toBe('deep');
    });

    test('DEEP_AVAILABLE=false + 非 deep tier はそのまま', () => {
      config.DEEP_AVAILABLE = false;
      const r = applyDeepAvailability({ tier: 'light', prompt: 'x' }, false);
      expect(r.tier).toBe('light');
    });
  });
});
