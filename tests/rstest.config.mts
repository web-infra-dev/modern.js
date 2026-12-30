import { defineConfig } from '@rstest/core';

export default defineConfig({
  root: __dirname,
  include: ['integration/**/*.(spec|test).[jt]s?(x)'],
  exclude: [
    'integration/rstest/**',
    ...(process.env.BUN_BIN ? [] : ['integration/ssr/tests/bun.test.ts']),
  ],
  globals: true,
  // Framework tests spawn many build/dev-server/puppeteer tasks; cap file-level
  // concurrency to avoid CI resource contention without changing assertions.
  pool: {
    maxWorkers: '50%',
  },
  retry: 1,
  testTimeout: 60_000,
  hookTimeout: 60_000,
});
