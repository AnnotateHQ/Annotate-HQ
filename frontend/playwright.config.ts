import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests (real browser → frontend → /api → backend → DB).
 *
 * These run against the Docker stack (the same one users run) rather than a
 * second dev server, so there is one way to launch the app and the tests use
 * the real production bundle behind nginx. Start it first:
 *
 *   cd infrastructure/docker
 *   ANNOTATEHQ_RATE_LIMIT_ENABLED=false docker compose up -d
 *
 * After changing frontend code, rebuild that image before re-running:
 * `docker compose up -d --build frontend`.
 *
 * The rate-limit flag matters because the whole suite hits the API from a
 * single address, which the per-IP limiter (correctly) treats as abuse. The
 * seeding helpers retry 429s, so a forgotten flag slows a run rather than
 * failing it, but browser-side polling can still hit the limit.
 */
export default defineConfig({
  testDir: './e2e',
  // The workflow suite needs the AI services: playwright.workflows.config.ts.
  testIgnore: '**/workflows/**',
  // One shared login for the whole run; see e2e/global-setup.ts.
  globalSetup: './e2e/global-setup.ts',
  // Removes any organization a failed spec left behind, so repeated runs do
  // not fill the dev database with leftovers.
  globalTeardown: './e2e/global-teardown.ts',
  // Specs create their own organizations through the API, and when the
  // backend's per-IP limiter answers 429 the seeding helpers wait and retry,
  // which can take a while.
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  // In CI, also write the HTML report, which the workflow uploads with the
  // traces in test-results/ when a run fails.
  reporter: process.env.CI ? [['line'], ['html', { open: 'never' }]] : 'list',
  use: {
    // Set E2E_BASE_URL to run the suite against another stack.
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
