/* rslint-disable @typescript-eslint/no-unused-vars -- Keep the transform callback's input bindings. */
import type { ProjectConfig } from '@rstest/core';
import { withTestPreset } from '@scripts/rstest-config';

const commonConfig: ProjectConfig = {
  setupFiles: ['@scripts/rstest-config/setup.ts'],
  globals: true,
  tools: {
    swc: {
      jsc: {
        transform: {
          react: {
            runtime: 'automatic',
          },
        },
      },
    },
  },
};

export default {
  projects: [
    withTestPreset({
      name: 'plugin-runtime-node',
      testEnvironment: 'node',
      exclude: [
        'tests/router/prefetch.test.tsx',
        'tests/router/memoryRouter.test.tsx',
        'tests/router/memoryRouter.node.test.tsx',
        'tests/resources/scheduler.test.ts',
        'tests/router/deferredData.node.test.tsx',
        'tests/progressive/stage.test.tsx',
      ],
      extends: commonConfig,
      plugins: [
        {
          name: 'plugin-runtime-node',
          setup: api => {
            api.transform(
              { test: /document[\\/]+cli[\\/]+index\.ts$/ },
              ({ code }: { code: string }) => {
                return code.replace(
                  "require.resolve('../')",
                  `require.resolve('../index.ts', {
        paths: [__dirname],
      });`,
                );
              },
            );
          },
        },
      ],
    }),
    withTestPreset({
      name: 'plugin-runtime-node-router',
      testEnvironment: 'node',
      output: {
        bundleDependencies: ['@modern-js/render', 'react-server-dom-rspack'],
      },
      include: [
        'tests/router/memoryRouter.node.test.tsx',
        'tests/router/deferredData.node.test.tsx',
      ],
      extends: commonConfig,
      tools: {
        rspack: config => {
          config.resolve = config.resolve || {};
          config.resolve.extensions = [
            '.node.tsx',
            '.node.ts',
            ...(config.resolve.extensions || [
              '.tsx',
              '.ts',
              '.jsx',
              '.js',
              '.json',
            ]),
          ];
        },
      },
    }),
    withTestPreset({
      name: 'plugin-runtime-client',
      testEnvironment: 'happy-dom',
      output: {
        bundleDependencies: ['@modern-js/render', 'react-server-dom-rspack'],
      },
      include: [
        'tests/router/prefetch.test.tsx',
        'tests/router/memoryRouter.test.tsx',
        'tests/resources/scheduler.test.ts',
        'tests/progressive/stage.test.tsx',
      ],
      extends: commonConfig,
      plugins: [
        {
          name: 'plugin-runtime-node',
          setup: api => {
            api.transform(
              { test: /PrefetchLink\.tsx$/ },
              ({
                code,
                resourcePath,
              }: {
                code: string;
                resourcePath: string;
              }) => {
                return code.replace(
                  '__webpack_chunk_load__',
                  '__webpack_chunk_load_test__',
                );
              },
            );
          },
        },
      ],
      source: {
        define: {
          WEBPACK_CHUNK_LOAD: '__webpack_chunk_load_test__',
          WEBPACK_SET_CHUNK_LOAD:
            '(fn => { globalThis.__webpack_chunk_load_test__ = fn; })',
          WEBPACK_GET_SCRIPT_FILENAME: '__webpack_get_script_filename_test__',
          WEBPACK_PUBLIC_PATH: '__webpack_public_path_test__',
          WEBPACK_NONCE: '__webpack_nonce_test__',
        },
      },
    }),
  ],
};
