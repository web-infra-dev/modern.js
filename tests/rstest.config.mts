import { existsSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@rstest/core';
import { executablePath } from 'puppeteer';

const env: NodeJS.ProcessEnv = {};
if (process.platform === 'darwin') {
  // Use the same browser as the behavior verifier. Respect explicit paths
  // and installations that only include the full Chrome binary.
  if (!process.env.PUPPETEER_EXECUTABLE_PATH) {
    const shell = executablePath({ headless: 'shell' });
    if (existsSync(shell)) env.PUPPETEER_EXECUTABLE_PATH = shell;
  }
  // Build and dev commands load the same CLI modules in fresh processes.
  env.NODE_COMPILE_CACHE =
    process.env.NODE_COMPILE_CACHE ??
    path.resolve(__dirname, 'node_modules/.cache/modern-e2e');
}

export default defineConfig({
  root: __dirname,
  env,
  include: ['integration/**/*.(spec|test).[jt]s?(x)'],
  exclude: [
    'integration/rstest/**',
    ...(process.env.BUN_BIN ? [] : ['integration/ssr/tests/bun.test.ts']),
  ],
  globals: true,
  // Framework tests spawn many build/dev-server/puppeteer tasks; cap file-level
  // concurrency to avoid CI resource contention without changing assertions.
  pool: {
    // The lighter macOS browser leaves room for one more worker.
    maxWorkers: process.platform === 'darwin' ? 5 : 4,
  },
  retry: 0,
  testTimeout: 60_000,
  hookTimeout: 60_000,
});
