import { defineConfig, devices } from '@playwright/test';

/**
 * Workflow tests: what a team does with the platform, start to finish, through
 * the pages (e2e/workflows). Unlike the e2e suite they need the whole stack,
 * the AI services included, with sign-up open and the request limits on, as
 * in production (workflow 16 fails without them):
 *
 *   ANNOTATEHQ_RATE_LIMIT_ENABLED=true ANNOTATEHQ_ALLOW_REGISTRATION=true docker compose up -d
 *   E2E_BASE_URL=http://localhost:3000 npm run test:workflows
 *
 * They also need ffmpeg on the PATH, with libx265, to make their test videos. Each workflow
 * makes its own organization and people. Results, logs and pictures go to
 * test-results/workflows.
 */
export default defineConfig({
  testDir: './e2e/workflows',
  timeout: 45 * 60_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'test-results/workflows-report' }]],
  outputDir: 'test-results/workflows-output',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100',
    viewport: { width: 1440, height: 900 },
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chrome',
      use: {
        ...devices['Desktop Chrome'],
        channel: 'chrome',
        viewport: { width: 1440, height: 900 },
      },
    },
    // The editor workflows again in Edge.
    {
      name: 'edge',
      grep: /@editor/,
      use: {
        ...devices['Desktop Edge'],
        channel: 'msedge',
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
});
