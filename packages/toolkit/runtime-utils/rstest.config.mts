import { withTestPreset } from '@scripts/rstest-config';

const tools = {
  swc: { jsc: { transform: { react: { runtime: 'automatic' as const } } } },
};

export default {
  projects: [
    withTestPreset({
      name: 'runtime-utils-node',
      root: __dirname,
      testEnvironment: 'node',
      tools,
      exclude: [
        'tests/universal/cache-client.test.ts',
        'tests/browser/**/*.{test,spec}.{js,cjs,mjs,ts,tsx}',
      ],
      globals: true,
    }),
    withTestPreset({
      name: 'runtime-utils-client',
      root: __dirname,
      testEnvironment: 'jsdom',
      include: [
        'tests/universal/cache-client.test.ts',
        'tests/browser/**/*.{test,spec}.{js,cjs,mjs,ts,tsx}',
      ],
      globals: true,
      tools,
    }),
  ],
};
