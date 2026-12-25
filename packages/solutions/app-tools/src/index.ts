import path from 'path';
import { pathToFileURL } from 'node:url';
import { getLocaleLanguage } from '@modern-js/i18n-utils/language-detector';
import { createAsyncHook } from '@modern-js/plugin';
import {
  cleanRequireCache,
  deprecatedCommands,
  dynamicImport,
  emptyDir,
  getArgv,
  getCommand,
} from '@modern-js/utils';
import {
  buildCommand,
  deployCommand,
  devCommand,
  infoCommand,
  inspectCommand,
  serverCommand,
} from './commands';
import { compatPlugin } from './compat';
import { DEFAULT_RUNTIME_CONFIG_FILE } from './constants';
import { i18n } from './locale';
import analyzePlugin from './plugins/analyze';
import { isHelpOnlyCommand } from './plugins/analyze/utils';
import deployPlugin from './plugins/deploy';
import devLockPlugin from './plugins/devLock';
import initializePlugin from './plugins/initialize';
import serverBuildPlugin from './plugins/serverBuild';
import type { AppTools, CliPlugin } from './types';
import type {
  AfterPrepareFn,
  BeforeGenerateRoutesFn,
  BeforePrintInstructionsFn,
  CheckEntryPointFn,
  DeplpoyFn,
  GenerateEntryCodeFn,
  ModifyBuilderEnvironmentsFn,
  ModifyEntrypointsFn,
  ModifyFileSystemRoutesFn,
} from './types/plugin';
import { generateWatchFiles } from './utils/generateWatchFiles';
import { getBuildWorkerPayload } from './builder/parallel';
import { initAppContext } from './utils/initAppContext';
import { restart } from './utils/restart';
import type { ResolveModernRsbuildConfigOptions } from './rsbuild';

// Avoid pulling the builder into the CLI startup graph for this small helper.
const castArray = <T>(arr?: T | T[]): T[] => {
  if (arr === undefined) {
    return [];
  }
  return Array.isArray(arr) ? arr : [arr];
};

export * from './defineConfig';

export const appTools = (): CliPlugin<AppTools> => ({
  name: '@modern-js/app-tools',
  usePlugins: [
    devLockPlugin(),
    compatPlugin(),
    initializePlugin(),
    analyzePlugin(),
    serverBuildPlugin(),
    deployPlugin(),
  ],
  post: [
    '@modern-js/plugin-initialize',
    '@modern-js/plugin-analyze',
    '@modern-js/plugin-ssr',
    '@modern-js/plugin-document',
    '@modern-js/plugin-router',
    '@modern-js/plugin-polyfill',
  ],
  registryHooks: {
    onAfterPrepare: createAsyncHook<AfterPrepareFn>(),
    deploy: createAsyncHook<DeplpoyFn>(),
    checkEntryPoint: createAsyncHook<CheckEntryPointFn>(),
    modifyEntrypoints: createAsyncHook<ModifyEntrypointsFn>(),
    modifyBuilderEnvironments: createAsyncHook<ModifyBuilderEnvironmentsFn>(),
    modifyFileSystemRoutes: createAsyncHook<ModifyFileSystemRoutesFn>(),
    generateEntryCode: createAsyncHook<GenerateEntryCodeFn>(),
    onBeforeGenerateRoutes: createAsyncHook<BeforeGenerateRoutesFn>(),
    onBeforePrintInstructions: createAsyncHook<BeforePrintInstructionsFn>(),
  },
  setup: api => {
    const context = api.getAppContext();
    const userConfig = api.getConfig();
    const locale = getLocaleLanguage();
    i18n.changeLanguage({ locale });
    api.updateAppContext(
      initAppContext({
        metaName: context.metaName,
        appDirectory: context.appDirectory,
        runtimeConfigFile: DEFAULT_RUNTIME_CONFIG_FILE,
        tempDir: userConfig.output?.tempDir,
      }),
    );

    api.addCommand(async ({ program }) => {
      await devCommand(program, api);
      await buildCommand(program, api);
      serverCommand(program, api);
      deployCommand(program, api);
      inspectCommand(program, api);
      infoCommand(program, api);
      deprecatedCommands(program);
    });

    api.onPrepare(async () => {
      // The main process cleaned dist; a build worker writes into it.
      if (getBuildWorkerPayload()) {
        return;
      }
      const command = getCommand();

      // CLI `deploy --skip-build` reuses the previous build output, so it must
      // not clean dist.
      if (command === 'deploy') {
        const isSkipBuild = ['-s', '--skip-build'].some(tag => {
          return getArgv().includes(tag);
        });
        if (isSkipBuild) {
          return;
        }
      }

      // Clean dist before the build output is generated. This must run here in
      // `onPrepare` (before the analyze plugin's `generateEntryCode`, which
      // writes `nestedRoutes.json` into dist), NOT in the `build`/`dev`
      // commands which run afterwards and would delete it.
      if (
        ['dev', 'start', 'build', 'deploy'].includes(command) &&
        !isHelpOnlyCommand()
      ) {
        const resolvedConfig = api.getNormalizedConfig();
        if (resolvedConfig.output.cleanDistPath) {
          const appContext = api.getAppContext();
          await emptyDir(appContext.distDirectory);
        }
      }
    });

    api.addWatchFiles(async () => {
      const appContext = api.getAppContext();
      const config = api.getNormalizedConfig();
      const files = await generateWatchFiles(
        appContext,
        config.source.configDir,
      );

      const watchFiles = castArray(config.dev.watchFiles);
      watchFiles.forEach(({ type, paths }) => {
        if (type === 'reload-server') {
          files.push(...(Array.isArray(paths) ? paths : [paths]));
        }
      });

      return files;
    });

    api.onFileChanged(async e => {
      const { filename, eventType, isPrivate } = e;

      const { appDirectory, apiDirectory } = api.getAppContext();
      const relativeApiPath = path.relative(appDirectory, apiDirectory);
      const isApiProject = filename.startsWith(`${relativeApiPath}/`);

      if (
        !isPrivate &&
        (eventType === 'change' || eventType === 'unlink') &&
        !isApiProject
      ) {
        const { closeServer } = await import('./utils/createServer.js');
        await closeServer();
        await restart(api.getHooks(), filename);
      }
    });

    api.onBeforeRestart(() => {
      cleanRequireCache([require.resolve('./plugins/analyze')]);
    });
  },
});

export { defineConfig } from './defineConfig';

export { dev } from './commands/dev';
export { serve } from './commands/serve';
export { closeServer } from './utils/createServer';
export type { DeployOptions, DevOptions } from './utils/types';
export { generateWatchFiles } from './utils/generateWatchFiles';
export async function resolveModernRsbuildConfig(
  options: ResolveModernRsbuildConfigOptions,
) {
  // Keep the public API lazy so production-only CLI commands do not statically
  // include the builder or Rsbuild's optional Rsdoctor HTML integration.
  // Preserve loader-native TypeScript resolution for modern:source consumers.
  if (!process.env.MODERN_LIB_FORMAT) {
    const { resolveModernRsbuildConfig } = await import('./rsbuild.js');
    return resolveModernRsbuildConfig(options);
  }
  const ext = process.env.MODERN_LIB_FORMAT === 'esm' ? 'mjs' : 'js';
  const modulePath = path.join(__dirname, `rsbuild.${ext}`);
  const { resolveModernRsbuildConfig: resolve } = (await dynamicImport(
    pathToFileURL(modulePath).href,
  )) as typeof import('./rsbuild');
  return resolve(options);
}
export type { ResolveModernRsbuildConfigOptions };

export * from './types';

export { initAppContext };

export default appTools;

// TODO: check mergeConfig is equal to @modern-js/core
export { mergeConfig } from '@modern-js/plugin/cli';
