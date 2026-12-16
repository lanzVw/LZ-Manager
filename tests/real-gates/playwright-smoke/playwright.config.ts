import { defineConfig, devices } from '@playwright/test';

/**
 * BASE_URL 指向你要测的真实 Web 应用，例如：
 *   BASE_URL=http://localhost:5173 npm test        (Git Bash)
 *   $env:BASE_URL="http://localhost:5173"; npm test  (PowerShell)
 * 不设置时自动启动 fixtures/ 里的示例应用（webServer），保证开箱可跑。
 */
const BASE_URL = process.env.BASE_URL;
const isExternal = Boolean(BASE_URL);

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
    ['json', { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT ?? 'results.json' }],
  ],
  outputDir: 'test-results',
  use: {
    baseURL: BASE_URL ?? 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  // 只有测内置 fixture 时才拉起本地静态服务器；测外部应用时不启动。
  webServer: isExternal
    ? undefined
    : {
        command: 'node fixtures/server.mjs',
        url: 'http://127.0.0.1:4173',
        reuseExistingServer: !process.env.CI,
        timeout: 15_000,
      },
});
