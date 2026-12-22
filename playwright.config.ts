import { defineConfig, devices } from '@playwright/test'

const port = Number(process.env.PHARMACY_E2E_PORT ?? 4319)

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  timeout: 60000,
  expect: { timeout: 10000 },
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    viewport: { width: 1366, height: 768 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 768 } } },
  ],
  webServer: {
    command: 'node dist/server.mjs',
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    timeout: 60000,
    env: {
      PHARMACY_PORT: String(port),
      PHARMACY_DATA_DIR: '.e2e-data',
      PHARMACY_SEED_DEMO: '1',
      PHARMACY_RESET_DATA: '1',
      NODE_ENV: 'test',
    },
  },
})
