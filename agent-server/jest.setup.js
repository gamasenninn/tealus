/**
 * Jest セットアップ
 *
 * テスト実行環境では claude CLI の有無に依存せず、Deep agent が利用可能であると仮定する。
 * これにより CI（claude CLI が無い）でも本番想定のテストを通せる。
 *
 * config-deep-detection.test.js は個別に env を切り替えて検出ロジックをテストする。
 */
process.env.AGENT_DEEP_AVAILABLE_OVERRIDE = 'true';

// ★ 構造的なレビュー 2-3 (2026-12-02): テスト中は本番の .env を読まなくなった (config.mts)。
//   CI と同じダミーをここで入れる (.github/workflows/test.yml の agent-server の env と同じ値)。
//   手元でも CI と同じ条件で流れる = 本番の鍵がテストに渡らない
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'ci-test-secret';
if (!process.env.OPENAI_API_KEY) process.env.OPENAI_API_KEY = 'dummy-key-for-ci';

// ★★ #572 テストは本番 DB につながない。
//   config.mts の dotenv.config() は .env (本番の DB 設定) を読むが、既にある変数は上書きしない。
//   sessionManager の pool は DATABASE_URL を最優先にするので、ここでテスト用の DB を先に決める。
//   (2026-10-10 17:15、DB を差し替え忘れたテストが本番の room_members に 'u1' を投げていた)
//   ★ テスト用の DB は server と同じ (docker の tealus_postgres_test、5433)。CI では届かず、今までどおり接続失敗になる
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://tealus_test:tealus_test@127.0.0.1:5433/tealus_test';

// ★ 受け箱 (CC_QUEUE_DIR) と CC_INTAKE の固定は 2026-12-02 に外した。agent-server は受け箱を書かなくなった (docs/14、受け付けは本体)

// ★ 2026-12-30 読み上げの読みの表は gitignore のファイル (config/tts-reading.json) になった。
//   試しは手元の実物に頼らず、repo の試し用の表を指す (CI・採用者の手元と同じ条件、docs/05)
process.env.TTS_READING_HINTS_PATH = require('path').join(__dirname, '__tests__/fixtures/tts-reading.json');
