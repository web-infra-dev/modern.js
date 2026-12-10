import { defineConfig } from '@rstest/core';

export default defineConfig({
  root: __dirname,
  testEnvironment: 'node',
  buildCache: false,
  include: ['{core,modern}/*.test.mjs'],
  testTimeout: 60_000,
  // Keep Node's native file URLs for preloads, loaders and copied shim assets.
  tools: { rspack: { module: { parser: { javascript: { url: false } } } } },
});
