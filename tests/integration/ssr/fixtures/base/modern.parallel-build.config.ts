import fs from 'node:fs';
import path from 'node:path';
import type { AppToolsAPI } from '@modern-js/app-tools';
import baseConfig from './modern.config';

const base = baseConfig as {
  performance?: object;
  plugins?: unknown[];
  source?: { globalVars?: Record<string, string> };
  tools?: object;
};

// The regular config with the server environment compiled in a worker.
// TEST_PARALLEL_BUILD_CASE selects a scenario.
const scenario = process.env.TEST_PARALLEL_BUILD_CASE;

// Written by the `generated-module` scenario and compiled by both
// environments as an extra entry.
const generatedModule = path.join(
  __dirname,
  'node_modules/.parallel-build-test/generated.js',
);

const observationFile = path.join(
  __dirname,
  'node_modules/.parallel-build-test/observations.log',
);

const observe = (event: string, command: string) => {
  fs.mkdirSync(path.dirname(observationFile), { recursive: true });
  fs.appendFileSync(observationFile, `${event}|${process.pid}|${command}\n`);
};

// Produces a compile input in `onBeforeBuild`, after a delay longer than the
// start-up of the worker process.
const generateModulePlugin = () => ({
  name: 'test-generate-module',
  setup(api: { onBeforeBuild: (fn: () => Promise<void>) => void }) {
    api.onBeforeBuild(async () => {
      await new Promise(resolve => setTimeout(resolve, 3000));
      fs.mkdirSync(path.dirname(generatedModule), { recursive: true });
      fs.writeFileSync(
        generatedModule,
        `globalThis.__TEST_GENERATED__ = ${JSON.stringify(
          process.env.TEST_GENERATED_VALUE,
        )};\n`,
      );
    });
  },
});

const extraEnvironmentPlugin = {
  name: 'test-extra-environment',
  setup(api: AppToolsAPI) {
    const owner = scenario === 'worker-helper' ? 'server' : 'client';
    const extra = {
      source: { entry: { helper: 'data:text/javascript,self.postMessage(1)' } },
      output: { target: 'web-worker' as const },
      tools: { htmlPlugin: false as const },
    };
    if (scenario === 'early-helper') {
      api.modifyBuilderEnvironments(({ environments }) => ({
        environments: { ...environments, helper: extra },
      }));
    } else {
      api.modifyRsbuildConfig(({ environments }) => {
        if (environments?.[owner]) {
          environments.helper = extra;
        }
      });
    }
    api.modifyRspackConfig((config, { environment }) => {
      if (environment.name === owner) {
        config.dependencies = ['helper'];
      }
    });
  },
};

// Allowed by the type of `builderPlugins`: a promise inside a nested array.
const nestedBuilderPlugin = (command: string) => ({
  name: 'test-nested-builder-plugin',
  setup() {
    observe('nested-builder-plugin-setup', command);
    console.log('test-nested-builder-plugin setup');
  },
});

export default ({ command }: { command: string }) => ({
  ...base,
  plugins: [
    ...(base.plugins ?? []),
    {
      name: 'test-observe-build',
      setup(api: {
        onBeforeBuild: (fn: () => void) => void;
        onAfterBuild: (fn: () => void) => void;
      }) {
        api.onBeforeBuild(() => observe('onBeforeBuild', command));
        api.onAfterBuild(() => observe('onAfterBuild', command));
      },
    },
    ...(scenario === 'generated-module' ? [generateModulePlugin()] : []),
    ...(scenario?.endsWith('-helper') ? [extraEnvironmentPlugin] : []),
  ],
  ...(scenario === 'nested-builder-plugins'
    ? {
        builderPlugins: [[Promise.resolve(nestedBuilderPlugin(command))]],
      }
    : {}),
  performance: {
    ...base.performance,
    parallelBuild: process.env.TEST_PARALLEL_BUILD === 'true',
  },
  source: {
    ...base.source,
    globalVars: {
      ...base.source?.globalVars,
      // Evaluates to a different value in every process.
      ...(scenario === 'unstable-config'
        ? { 'process.env.BUILD_STAMP': `${process.pid}-${Date.now()}` }
        : {}),
    },
  },
  tools: {
    ...base.tools,
    rspack: (
      config: {
        entry?: Record<string, unknown>;
        plugins?: unknown[];
        dependencies?: string[];
      },
      {
        isServer,
        rspack,
      }: {
        isServer: boolean;
        rspack: { BannerPlugin: new (options: object) => unknown };
      },
    ) => {
      observe(`rspack:${isServer ? 'server' : 'client'}`, command);
      if (scenario === 'client-depends-on-server' && !isServer) {
        config.dependencies = ['server'];
      }
      if (scenario === 'server-depends-on-client' && isServer) {
        config.dependencies = ['client'];
      }
      if (scenario === 'server-error' && isServer) {
        throw new Error('server environment config error');
      }
      if (scenario === 'large-worker-log' && isServer) {
        // Ends the worker's compile with more log output than a pipe holds.
        config.plugins?.push({
          apply(compiler: {
            hooks: { done: { tap: (name: string, fn: () => void) => void } };
          }) {
            compiler.hooks.done.tap('test-large-worker-log', () => {
              const line = 'x'.repeat(100);
              for (let i = 0; i < 40000; i++) {
                console.log(`test-worker-log ${i} ${line}`);
              }
              console.log('TEST_WORKER_LOG_END');
            });
          },
        });
      }
      if (scenario === 'command') {
        // Records the command the config was evaluated for in every entry.
        config.plugins?.push(
          new rspack.BannerPlugin({
            banner: `globalThis.__TEST_CONFIG_COMMAND__ = "TEST_CONFIG_COMMAND=${command}";`,
            raw: true,
            entryOnly: true,
          }),
        );
      }
      if (scenario === 'generated-module') {
        config.entry = { ...config.entry, 'test-generated': generatedModule };
      }
    },
  },
});
