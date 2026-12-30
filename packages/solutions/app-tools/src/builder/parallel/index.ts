import { type ChildProcess, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { BuilderInstance, RspackConfig } from '@modern-js/builder';
import { getArgv, getCommand, isUseRsc, logger } from '@modern-js/utils';
import type { AppNormalizedConfig } from '../../types';
import type { AppToolsContext } from '../../types/plugin';
import { registerBuildWorker } from '../../utils/devLock';
import type { RunOptions } from '../../run';

const LOG_PREFIX = '[parallel-build]';
const WORKER_LOG_PREFIX = '[server]';

/** The app context fields produced by planning that the compile needs. */
const SNAPSHOT_KEYS = [
  'entrypoints',
  'checkedEntries',
  'serverRoutes',
  'htmlTemplates',
  'partialsByEntrypoint',
  'eagerRouteComponentFilesByEntry',
  'apiOnly',
  'port',
  'distDirectory',
  'internalDirectory',
] as const;

export type AppContextSnapshot = Partial<
  Record<(typeof SNAPSHOT_KEYS)[number], unknown>
>;

export interface WorkerPayload {
  runOptions: RunOptions;
  /**
   * The command line of the main process, without the executable and the
   * script. The worker loads the config for the same command and flags.
   */
  argv: string[];
  environments: string[];
  snapshot: AppContextSnapshot;
  digest: Record<string, string>;
}

export type WorkerResult = { ok: true } | { ok: false; message: string };

interface ParallelBuildPlan {
  workerEnvironments: string[];
}

let runOptions: RunOptions | undefined;
let plan: ParallelBuildPlan | undefined;
let running: Promise<void> | undefined;
let stopWorker: (() => void) | undefined;
let workerPayload: WorkerPayload | undefined;

/**
 * Called by the worker entry before the CLI is initialised. The marker is
 * module state rather than an environment variable, so both processes see
 * the same environment and inject the same variables into the bundles.
 */
export const setBuildWorkerPayload = (payload: WorkerPayload) => {
  workerPayload = payload;
};

/** The planning results sent by the main process; undefined outside a worker. */
export const getBuildWorkerPayload = () => workerPayload;

/** Remembered so the worker can be started with the options of this CLI run. */
export const rememberRunOptions = (options: RunOptions) => {
  runOptions = options;
};

const stable = (value: unknown): unknown => {
  if (typeof value === 'function') {
    return '[function]';
  }
  if (Array.isArray(value)) {
    return value.map(stable);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map(key => [key, stable((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
};

const hash = (value: unknown) =>
  createHash('md5')
    .update(JSON.stringify(stable(value)) ?? 'undefined')
    .digest('hex');

/**
 * Digests of the plain-data parts of the config that both compilers must
 * agree on. The worker recomputes them from its own config evaluation.
 */
export const createConfigDigest = (
  config: AppNormalizedConfig,
  appContext: Pick<AppToolsContext, 'entrypoints'>,
): Record<string, string> => ({
  'source.define': hash(config.source?.define),
  'source.globalVars': hash(config.source?.globalVars),
  'output.distPath': hash(config.output?.distPath),
  'output.assetPrefix': hash(config.output?.assetPrefix),
  'server.ssr': hash(config.server?.ssr),
  'server.ssrByEntries': hash(config.server?.ssrByEntries),
  entrypoints: hash((appContext.entrypoints || []).map(e => e.entryName)),
});

/**
 * Decide, while the builder is created, whether the server environment is
 * compiled by a worker process. Returns the environments to remove from the
 * builder of this process.
 */
export const planParallelBuild = (
  config: AppNormalizedConfig,
  environmentNames: string[],
): string[] => {
  plan = undefined;
  const enabled = (config.performance as { parallelBuild?: boolean })
    ?.parallelBuild;
  if (!enabled || workerPayload) {
    return [];
  }
  const skip = (reason: string): string[] => {
    logger.info(
      `${LOG_PREFIX} Skipping parallel build: ${reason}. Environments: [${environmentNames.join(', ')}].`,
    );
    return [];
  };
  const command = getCommand();
  if (command !== 'build' && command !== 'deploy') {
    return skip('only build and deploy support parallel compilation');
  }
  const flag = getArgv().find(arg =>
    ['-w', '--watch', '--analyze'].includes(arg),
  );
  if (flag) {
    return skip(`${flag} requires a single process`);
  }
  if (process.env.BUNDLE_ANALYZE === 'true') {
    return skip('BUNDLE_ANALYZE=true requires a single process');
  }
  if (process.env.RSDOCTOR === 'true') {
    return skip('RSDOCTOR=true requires a single process');
  }
  if (!runOptions) {
    return skip('CLI run options are unavailable');
  }
  if (isUseRsc(config)) {
    return skip('performance.parallelBuild does not support RSC');
  }
  if (
    environmentNames.length !== 2 ||
    !environmentNames.includes('client') ||
    !environmentNames.includes('server')
  ) {
    return skip('expected exactly the client and server environments');
  }

  plan = { workerEnvironments: ['server'] };
  return plan.workerEnvironments;
};

// Rspack enforces dependencies within a MultiCompiler. A single compiler
// can silently ignore a dependency on a compiler in the other process.
const checkDependencies = (configs: RspackConfig[]) => {
  let local: Set<string | undefined> | undefined;
  for (const config of configs) {
    if (!config.dependencies?.length) {
      continue;
    }
    local ??= new Set(configs.map(item => item.name));
    for (const dependency of config.dependencies) {
      if (!local.has(dependency)) {
        throw new Error(
          `${LOG_PREFIX} Rspack compiler "${config.name}" depends on "${dependency}", which is not in this process. Check the compiler name or set performance.parallelBuild to false.`,
        );
      }
    }
  }
};

// Register after the project's builder plugins so their compiler hooks can
// finish setting dependencies before we validate the local configurations.
export const registerParallelBuildCheck = (builder: BuilderInstance) => {
  if (!plan && !workerPayload) {
    return;
  }
  builder.addPlugins([
    {
      name: 'modern:parallel-build-dependencies',
      setup(api) {
        api.onBeforeCreateCompiler({
          order: 'post',
          handler: ({ bundlerConfigs, environments }) => {
            // A plugin can add environments after the main process assigns
            // the worker. Only log again if the actual selection changed.
            const assigned = workerPayload?.environments;
            if (
              assigned &&
              (bundlerConfigs.length !== assigned.length ||
                assigned.some(name => !environments[name]))
            ) {
              logger.warn(
                `${LOG_PREFIX} Worker environments after plugin setup: [${Object.keys(environments).join(', ')}]. Check that plugins register each environment in the intended process.`,
              );
            }
            checkDependencies(bundlerConfigs);
          },
        });
      },
    },
  ]);
};

const pipeLines = (
  stream: NodeJS.ReadableStream | null,
  target: NodeJS.WriteStream,
) => {
  if (!stream) {
    return;
  }
  let rest = '';
  stream.on('data', chunk => {
    rest += chunk.toString();
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${WORKER_LOG_PREFIX} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (rest) {
      target.write(`${WORKER_LOG_PREFIX} ${rest}\n`);
    }
  });
};

/**
 * Start the worker compile planned by `planParallelBuild`, if any. Called
 * once the steps that prepare the compile inputs in the main process (route
 * generation and the `onBeforeBuild` hooks) have succeeded, so the worker
 * never reads the inputs before they are complete.
 */
export const startParallelBuild = (
  config: AppNormalizedConfig,
  appContext: AppToolsContext,
  environments: Record<string, unknown>,
) => {
  if (!plan || !runOptions || running) {
    return;
  }
  const snapshot: AppContextSnapshot = {};
  for (const key of SNAPSHOT_KEYS) {
    snapshot[key] = (appContext as unknown as Record<string, unknown>)[key];
  }
  const payload: WorkerPayload = {
    runOptions: { ...runOptions, initialLog: undefined },
    argv: process.argv.slice(2),
    environments: plan.workerEnvironments,
    // Structured clone keeps Map and Set values and rejects anything that
    // cannot cross the process boundary.
    snapshot: structuredClone(snapshot),
    digest: createConfigDigest(config, appContext),
  };

  const ext = process.env.MODERN_LIB_FORMAT === 'esm' ? 'mjs' : 'js';
  const child: ChildProcess = fork(path.join(__dirname, `worker.${ext}`), [], {
    cwd: appContext.appDirectory,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
  });
  pipeLines(child.stdout, process.stdout);
  pipeLines(child.stderr, process.stderr);

  const stop = () => {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
    }
  };
  stopWorker = stop;
  process.on('exit', stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  logger.info(
    `${LOG_PREFIX} Compiling the server environment in a worker process. Main: [${Object.keys(environments).join(', ')}]. Assigned to worker: [${plan.workerEnvironments.join(', ')}].`,
  );
  running = new Promise<void>((resolve, reject) => {
    let result: WorkerResult | undefined;
    child.on('message', message => {
      result = message as WorkerResult;
    });
    let releaseWorker: (() => void) | undefined;
    let failure: Error | undefined;
    child.on('error', error => {
      failure = error;
      stop();
    });
    child.on('close', code => {
      if (stopWorker === stop) {
        stopWorker = undefined;
      }
      process.off('exit', stop);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      releaseWorker?.();
      if (failure) {
        reject(failure);
      } else if (result?.ok && code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${LOG_PREFIX} The server environment failed to compile${
              result && !result.ok
                ? `: ${result.message}`
                : ` (exit code ${code}).`
            }`,
          ),
        );
      }
    });
    try {
      if (child.pid) {
        releaseWorker = registerBuildWorker(
          appContext.appDirectory,
          appContext.metaName,
          child.pid,
        );
      }
      child.send(payload);
    } catch (error) {
      failure = error as Error;
      stop();
    }
  });
  // The rejection is reported by `waitForParallelBuild`.
  running.catch(() => {});
};

/** Resolves once the worker compile, if one was started, has finished. */
export const waitForParallelBuild = async () => {
  if (!running) {
    return;
  }
  const current = running;
  running = undefined;
  stopWorker = undefined;
  plan = undefined;
  await current;
};

/**
 * Terminate and await any still-running worker process when the main build
 * aborts early before `waitForParallelBuild` runs, so the build lock is not
 * released while a worker is still writing output.
 */
export const abortParallelBuild = async () => {
  if (!running) {
    plan = undefined;
    stopWorker = undefined;
    return;
  }
  const current = running;
  const stop = stopWorker;
  running = undefined;
  stopWorker = undefined;
  plan = undefined;
  stop?.();
  await current.catch(() => {});
};
