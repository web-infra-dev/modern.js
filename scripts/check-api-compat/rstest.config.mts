import { defineConfig } from '@rstest/core';

export default defineConfig({
  root: __dirname,
  include: ['api-compat.test.mjs'],
  testEnvironment: 'node',
});
