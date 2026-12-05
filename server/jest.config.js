module.exports = {
  // ★ 12-05 (小野さん判断): 前のテストの呼び出しの跡を、テストごとに消す (mockClear。差し替えた中身は消さない)。
  //   跡が残っていると、「出たこと」を確かめるテストは前のテストの行を拾って空振りし、「出ないこと」を確かめるテストは誤って落ちる
  //   (12-05 に rlsNoUserWarn が CI で落ち、appLogin の 1 本は守りを消しても通る形だった)
  clearMocks: true,
  testEnvironment: 'node',
  testMatch: [
    '**/__tests__/**/*.test.js',
    '**/__tests__/**/*.test.mts',
  ],
  setupFiles: ['./jest.setup.js'],
  // ★ ログの出力先を全テストで潰す (2026-09-08)。個別の jest.mock だと 81 中 11 しか塞げず、
  //   本番ログにテストの行が混ざって「本番の状態」と誤読する事故が起きた。入口で止める。
  setupFilesAfterEnv: ['./jest.setupAfterEnv.js'],
  // ★ #576 一時フォルダの後片づけ (MEDIA_ROOT / LOCAL_TTL_PATH は jest.setup.js が os.tmpdir() に向ける)
  globalTeardown: './jest.globalTeardown.js',
  testTimeout: 15000,
  // #330 TS 移行: 変換済み .mts を CJS に transform して JS テストと混在させる
  // (拡張子なし require は moduleFileExtensions の順で .mts も解決される)
  moduleFileExtensions: ['js', 'mts', 'json', 'node'],
  transform: {
    // transform を定義すると default (babel-jest) が外れ .js テストの jest.mock 巻き上げが
    // 消えるため明示復元 (agent-server で顕在化した地雷の予防)
    '^.+\\.js$': 'babel-jest',
    '^.+\\.mts$': ['@swc/jest', {
      jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
      // ignoreDynamic: ESM 専用 package (file-type 等) の動的 import を require に変換せず素通しする
      module: { type: 'commonjs', ignoreDynamic: true },
    }],
  },
};
