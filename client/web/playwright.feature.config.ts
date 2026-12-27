import { defineConfig, devices } from '@playwright/test'

/**
 * The feature walkthrough video. It records the workspace UI against scripted
 * backend answers, so the recording can run hermetically (no real payments,
 * relays or store calls). The video itself is generated under test-results and
 * is deliberately not committed.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/workspace-feature.spec.ts',
  timeout: 420_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: 'line',
  use: {
    baseURL: 'http://localhost:5179',
    trace: 'off',
    actionTimeout: 15_000,
    video: { mode: 'on', size: { width: 1920, height: 1080 } },
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  },
  webServer: [
    {
      command: 'node relay-server.js',
      cwd: '../../e2e-nostr',
      env: { ...process.env, PORT: '4699' },
      port: 4699,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: 'node_modules/.bin/vite --port 5179 --strictPort',
      env: { ...process.env, E2E: '1', VITE_DEFAULT_RELAYS: 'ws://localhost:4699' },
      url: 'http://localhost:5179',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1920, height: 1080 },
        deviceScaleFactor: 1,
      },
    },
  ],
})
