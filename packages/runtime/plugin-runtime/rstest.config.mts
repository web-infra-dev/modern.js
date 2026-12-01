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
      resolve: {
        extensions: [
          '.node.ts',
          '.node.tsx',
          '.ts',
          '.tsx',
          '.js',
          '.jsx',
          '.mjs',
          '.cjs',
          '.json',
        ],
      },
      output: {
        bundleDependencies: ['@modern-js/render', 'react-server-dom-rspack'],
      },
      exclude: [
        'tests/application/browser.test.tsx',
        'tests/mf/browser.test.tsx',
        'tests/mf/discovery.browser.test.tsx',
        'tests/ssr/browserHydration.test.tsx',
        'tests/router/prefetch.test.tsx',
        'tests/router/memoryRouter.test.tsx',
        'tests/router/memoryRouter.node.test.tsx',
        'tests/router/routeScopeBrowser.test.tsx',
        'tests/router/remoteNavigation.test.tsx',
        'tests/router/remoteNavigationIdentity.test.tsx',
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
      include: ['tests/router/memoryRouter.node.test.tsx'],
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
      resolve: {
        conditionNames: ['modern:source', 'browser', 'import', 'default'],
      },
      output: {
        bundleDependencies: [
          '@modern-js/render',
          'react-server-dom-rspack',
          '@module-federation/bridge-react',
        ],
      },
      include: [
        'tests/application/browser.test.tsx',
        'tests/mf/browser.test.tsx',
        'tests/mf/discovery.browser.test.tsx',
        'tests/ssr/browserHydration.test.tsx',
        'tests/router/prefetch.test.tsx',
        'tests/router/memoryRouter.test.tsx',
        'tests/router/routeScopeBrowser.test.tsx',
        'tests/router/remoteNavigation.test.tsx',
        'tests/router/remoteNavigationIdentity.test.tsx',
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
        },
      },
    }),
  ],
};
