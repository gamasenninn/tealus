// 配達役 (docs/12)。agent-server と同じく .mts を swc で CJS に変換して Jest で走らせる
module.exports = {
  // ★ 12-05 (小野さん判断): 前のテストの呼び出しの跡を、テストごとに消す (mockClear。差し替えた中身は消さない)。
  //   跡が残っていると、「出たこと」を確かめるテストは前のテストの行を拾って空振りし、「出ないこと」を確かめるテストは誤って落ちる
  //   (12-05 に rlsNoUserWarn が CI で落ち、appLogin の 1 本は守りを消しても通る形だった)
  clearMocks: true,
  testMatch: ['**/__tests__/**/*.test.mts'],
  moduleFileExtensions: ['js', 'mts', 'json', 'node'],
  transform: {
    '^.+\.mts$': ['@swc/jest', {
      jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
      module: { type: 'commonjs', ignoreDynamic: true },
    }],
  },
};
