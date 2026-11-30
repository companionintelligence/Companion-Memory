import { defineConfig, devices } from 'playwright/test';

/**
 * The one check of the web app that needs a real browser: what error reporting sends (tests/egress). Kept out of the
 * Vitest suites, which run in Node and jsdom, where the SDK does not record or trace as it does in a browser.
 *
 *   yarn workspace @ci/fe-web test:egress
 */
export default defineConfig({
  testDir: './tests/egress',
  // Under the repository root's ignored test-results/.
  outputDir: '../../../test-results/web-egress',
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  timeout: 90_000,
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
