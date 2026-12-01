import path from 'path';
import type { AppTools, AppUserConfig, CliPlugin } from '@modern-js/app-tools';
import {
  SERVER_BUNDLE_DIRECTORY,
  ensureAbsolutePath,
  fs,
  logger,
} from '@modern-js/utils';
import {
  type BuildProcessMode,
  DEFAULT_CHILD_MAX_OLD_SPACE_MB,
  DEFAULT_CLIENT_THREAD_SHARE,
  DEFAULT_MAX_EFFECTIVE_CORES,
  DEFAULT_MIN_MEMORY_GIB,
  GIB,
  LOG_PREFIX,
  MODE_ENV,
  buildProcessResourceEnv,
  canRunParallelBuild,
  extractForwardedBuildArgs,
  findServerEnvironment,
  getServerStageRoot,
  getServerTempDir,
  isSSGEnabled,
  isServerChildProcess,
  mergeServerStageBundles,
  resolveBuildProcessMode,
  resolveMemoryLimitBytes,
} from './core';
import {
  type ServerBuildOutcome,
  resolveCliEntry,
  spawnServerBuildProcess,
} from './process';

export type {
  BuildProcessMode,
  DecisionReason,
  ParallelBuildDecision,
} from './core';
export {
  MODE_ENV,
  ROLE_ENV,
  canRunParallelBuild,
  isSSGEnabled,
  isServerChildProcess,
} from './core';

export interface ParallelBuildPluginOptions {
  /**
   * `single`: never split. `multi`: always split. `auto`: split when the
   * available memory is at least `minMemoryGiB`.
   * The `MODERN_BUILD_PROCESS_MODE` environment variable overrides this.
   * @default 'auto'
   */
  mode?: BuildProcessMode;
  /**
   * Minimum available memory (host total or cgroup limit, whichever is
   * smaller) for `auto` mode to split.
   * @default 28
   */
  minMemoryGiB?: number;
  /**
   * `--max-old-space-size` of the server build process, in MB.
   * @default 16384
   */
  childMaxOldSpaceMB?: number;
  /**
   * Share of the Rspack thread pool given to the client build; the rest goes
   * to the server build.
   * @default 0.65
   */
  clientThreadShare?: number;
  /**
   * Upper bound of cores taken into account when splitting the thread pool.
   * @default 24
   */
  maxEffectiveCores?: number;
  /**
   * Constructor names of Rspack plugins to drop from the server build
   * process, for plugins that must run only once per build.
   * @default []
   */
  childExcludePlugins?: string[];
  /**
   * CLI entry used to start the server build process.
   * @default process.argv[1]
   */
  cliPath?: string;
}

const reasonMessages: Partial<Record<string, string>> = {
  rsdoctor: 'Rsdoctor is enabled',
  'unsupported-environments':
    'the build has environments other than client and server',
  ssg: 'SSG is enabled',
  rsc: 'RSC is enabled',
};

export const parallelBuildPlugin = (
  options: ParallelBuildPluginOptions = {},
): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-parallel-build',

  setup: api => {
    const isChild = isServerChildProcess();
    const childExcludePlugins = options.childExcludePlugins ?? [];
    let activeServerBuild:
      { stageDir: string; promise: Promise<ServerBuildOutcome> } | undefined;

    // Wait for the server build and move its bundles into dist. Runs once;
    // later calls are no-ops.
    const finishServerBuild = async () => {
      if (!activeServerBuild) {
        return;
      }
      const { stageDir, promise } = activeServerBuild;
      activeServerBuild = undefined;

      const outcome = await promise;
      if (!outcome.ok) {
        fs.removeSync(stageDir);
        throw outcome.error;
      }
      mergeServerStageBundles({
        stageDir,
        distDirectory: api.getAppContext().distDirectory,
        bundleDirName: SERVER_BUNDLE_DIRECTORY,
      });
      logger.info(`${LOG_PREFIX} Merged the server bundles into dist.`);
    };

    // The merge is anchored at Rsbuild's own after-build hook with `pre`
    // order, which runs before the framework forwards the event to its
    // plugins. Every consumer of the server bundles (SSG, deploy, custom
    // plugins) therefore sees the merged dist, whatever its position in the
    // plugin list.
    const mergePlugins: NonNullable<AppUserConfig['builderPlugins']> = [
      {
        name: 'parallel-build-merge',
        setup(rsbuild) {
          rsbuild.onAfterBuild({ order: 'pre', handler: finishServerBuild });
        },
      },
    ];
    api.config(() => ({ builderPlugins: mergePlugins }));

    // Child: redirect every output before entries or routes are generated.
    api.modifyResolvedConfig(resolved => {
      if (!isChild) {
        return resolved;
      }
      const appContext = api.getAppContext();
      const output = (resolved.output ??= {});
      const stageRoot = getServerStageRoot(output.distPath?.root || 'dist');
      output.distPath = { ...(output.distPath || {}), root: stageRoot };

      const internalDirectory = getServerTempDir(appContext.internalDirectory);
      output.tempDir = path.relative(
        appContext.appDirectory,
        internalDirectory,
      );

      api.updateAppContext({
        distDirectory: ensureAbsolutePath(appContext.appDirectory, stageRoot),
        internalDirectory,
      });
      return resolved;
    });

    api.modifyBuilderEnvironments(({ environments }) => {
      const serverName = findServerEnvironment(environments);

      if (isChild) {
        if (!serverName) {
          throw new Error(
            `${LOG_PREFIX} The server build process started without a server environment.`,
          );
        }
        return { environments: { [serverName]: environments[serverName] } };
      }

      const appContext = api.getAppContext();
      const config = api.getNormalizedConfig();
      const mode = resolveBuildProcessMode(
        process.env[MODE_ENV],
        options.mode ?? 'auto',
      );
      const minMemoryBytes =
        (options.minMemoryGiB ?? DEFAULT_MIN_MEMORY_GIB) * GIB;
      const memoryLimitBytes = resolveMemoryLimitBytes();
      const decision = canRunParallelBuild({
        mode,
        isChild: false,
        command: appContext.command,
        argv: process.argv.slice(2),
        environmentNames: Object.keys(environments),
        serverEnvironmentName: serverName,
        ssg: isSSGEnabled(config.output),
        rsc: Boolean(config.server?.rsc),
        rsdoctor: process.env.RSDOCTOR === 'true',
        memoryLimitBytes,
        minMemoryBytes,
      });

      if (!decision.enabled) {
        if (decision.reason === 'insufficient-memory') {
          logger.info(
            `${LOG_PREFIX} Available memory ${(memoryLimitBytes / GIB).toFixed(1)} GiB is below ${minMemoryBytes / GIB} GiB, building in a single process.`,
          );
        } else if (mode !== 'single' && reasonMessages[decision.reason]) {
          logger.info(
            `${LOG_PREFIX} ${reasonMessages[decision.reason]}, building in a single process.`,
          );
        }
        return { environments };
      }

      const { mainRayonThreads, childEnv } = buildProcessResourceEnv({
        baseEnv: process.env,
        maxEffectiveCores:
          options.maxEffectiveCores ?? DEFAULT_MAX_EFFECTIVE_CORES,
        clientThreadShare:
          options.clientThreadShare ?? DEFAULT_CLIENT_THREAD_SHARE,
        childMaxOldSpaceMB:
          options.childMaxOldSpaceMB ?? DEFAULT_CHILD_MAX_OLD_SPACE_MB,
      });
      if (!process.env.RAYON_NUM_THREADS) {
        process.env.RAYON_NUM_THREADS = mainRayonThreads;
      }

      const stageDir = ensureAbsolutePath(
        appContext.appDirectory,
        getServerStageRoot(config.output?.distPath?.root || 'dist'),
      );
      fs.removeSync(stageDir);

      logger.info(
        `${LOG_PREFIX} Building the server environment in a separate process (client threads=${process.env.RAYON_NUM_THREADS}, server threads=${childEnv.RAYON_NUM_THREADS}).`,
      );
      activeServerBuild = {
        stageDir,
        promise: spawnServerBuildProcess({
          cliEntry: resolveCliEntry(options.cliPath),
          appDirectory: appContext.appDirectory,
          childEnv,
          args: extractForwardedBuildArgs(process.argv.slice(2)),
        }),
      };

      const { [serverName as string]: _server, ...clientEnvironments } =
        environments;
      return { environments: clientEnvironments };
    });

    api.modifyRspackConfig(config => {
      if (!isChild || childExcludePlugins.length === 0 || !config.plugins) {
        return config;
      }
      config.plugins = config.plugins.filter(plugin => {
        const name = (plugin as { constructor?: { name?: string } } | null)
          ?.constructor?.name;
        return !name || !childExcludePlugins.includes(name);
      });
      return config;
    });

    // Safety net for builds that bypass the Rsbuild hook (api-only builds).
    api.onAfterBuild(finishServerBuild);
  },
});

export default parallelBuildPlugin;
