import { defineConfig } from '@rstest/core';

export default defineConfig({
  root: __dirname,
  testEnvironment: 'node',
  include: ['*.test.mjs'],
  testTimeout: 30_000,
});
