import { defineConfig, devices } from '@playwright/test';

const PORT = process.env.E2E_PORT ?? '3398';

/**
 * 画面の端から端のテスト (e2e/README.md)。本体は start-server.mts が使い捨ての DB で起こす
 */
export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,                 // 1 つの DB を共有するので順に流す
  retries: 0,                 // ★ 揺れを「やり直しで緑」に隠さない
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  globalSetup: './seed.ts',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node start-server.mts',
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
