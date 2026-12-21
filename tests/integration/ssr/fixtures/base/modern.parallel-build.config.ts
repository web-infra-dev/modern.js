import fs from 'node:fs';
import path from 'node:path';
import baseConfig from './modern.config';

const base = baseConfig as {
  performance?: object;
  plugins?: unknown[];
  server?: object;
  source?: { globalVars?: Record<string, string> };
  tools?: object;
};

const enableBuildFaults = true;
const requestedScenario = process.env.TEST_PARALLEL_BUILD_CASE;
const scenario =
  !enableBuildFaults &&
  (requestedScenario === 'server-error' ||
    requestedScenario === 'unstable-config')
    ? undefined
    : requestedScenario;
const generatedModule = path.join(__dirname, '.build-input/generated.js');

const generateModulePlugin = () => ({
  name: 'test-generate-module',
  setup(api: { onBeforeBuild: (fn: () => Promise<void>) => void }) {
    api.onBeforeBuild(async () => {
      const input = await fetch(process.env.TEST_PREPARED_INPUT_URL!);
      if (!input.ok) throw new Error('Could not prepare build input');
      const value = await input.text();
      fs.mkdirSync(path.dirname(generatedModule), { recursive: true });
      fs.writeFileSync(
        generatedModule,
        `globalThis.__TEST_GENERATED__ = ${JSON.stringify(value)};\n`,
      );
    });
  },
});

type FixtureConfig = { entry?: Record<string, unknown>; plugins?: unknown[] };
type FixtureUtils = {
  isServer: boolean;
  rspack: { BannerPlugin: new (options: object) => unknown };
};

// A promise nested in a list is an allowed form of builderPlugins. Check what
// it adds to each actual compilation, not whether plugin setup was logged.
const nestedBuilderPlugin = {
  name: 'test-nested-builder-plugin',
  setup(api: {
    modifyRspackConfig: (
      callback: (config: FixtureConfig, utils: FixtureUtils) => void,
    ) => void;
  }) {
    api.modifyRspackConfig((config, { isServer, rspack }) => {
      config.plugins ??= [];
      config.plugins.push(
        new rspack.BannerPlugin({
          banner: `globalThis.__TEST_NESTED_PLUGIN__ = "NESTED_PLUGIN_${isServer ? 'SERVER' : 'CLIENT'}";`,
          raw: true,
          entryOnly: true,
        }),
      );
    });
  },
};

export default ({ command }: { command: string }) => ({
  ...base,
  plugins: [
    ...(base.plugins ?? []),
    ...(scenario === 'generated-module' ? [generateModulePlugin()] : []),
  ],
  ...(scenario === 'nested-builder-plugins'
    ? { builderPlugins: [[Promise.resolve(nestedBuilderPlugin)]] }
    : {}),
  performance: {
    ...base.performance,
    parallelBuild: process.env.TEST_PARALLEL_BUILD === 'true',
  },
  source: {
    ...base.source,
    globalVars: {
      ...base.source?.globalVars,
      ...(scenario === 'unstable-config'
        ? { 'process.env.BUILD_STAMP': `${process.pid}` }
        : {}),
    },
  },
  tools: {
    ...base.tools,
    rspack: (config: FixtureConfig, { isServer, rspack }: FixtureUtils) => {
      if (scenario === 'server-error' && isServer) {
        config.entry = {
          ...config.entry,
          'test-server-compilation-fault': path.join(
            __dirname,
            '.build-input/server-fault.js',
          ),
        };
      }
      const environment = isServer ? 'server' : 'client';
      config.plugins ??= [];
      config.plugins.push({
        apply(compiler: {
          hooks: {
            beforeRun: { tap(name: string, callback: () => void): void };
            beforeCompile: { tap(name: string, callback: () => void): void };
          };
        }) {
          compiler.hooks.beforeRun.tap('test-build-process', () => {
            console.log(`APP_COMPILE ${environment} ${process.pid}`);
          });
          if (scenario === 'generated-module') {
            compiler.hooks.beforeCompile.tap('test-read-build-input', () => {
              const input = fs.readFileSync(generatedModule, 'utf8');
              const value = input.match(/(?:STALE|FRESH)_VALUE\w*/)?.[0];
              console.log(`APP_BUILD_INPUT ${environment} ${value}`);
            });
          }
        },
      });
      if (scenario === 'command') {
        config.plugins.push(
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
