import path from 'node:path';
import {
  ensureAbsolutePath,
  getArgv,
  getCommand,
  minimist,
} from '@modern-js/utils';
import { getBuildWorkerPayload } from '../builder/parallel';
import type { AppTools, CliPlugin } from '../types';
import {
  acquireCommandLock,
  getDevLockIntent,
  normalizeLockOperation,
  releaseAllLocks,
  suspendForRestart,
} from '../utils/devLock';
import { isHelpOnlyCommand } from './analyze/utils';

/**
 * Registers the project operation lock. Runs first in `onPrepare` — after
 * every plugin's `modifyResolvedConfig` has finalized `internalDirectory` and
 * `distDirectory`, after port selection and before destructive cleanup (`emptyDir(distDirectory)` in app-tools,
 * `emptydirSync(internalDirectory)` in analyze, and downstream hooks).
 */
export default (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-dev-lock',
  post: [
    '@modern-js/app-tools',
    '@modern-js/plugin-initialize',
    '@modern-js/plugin-analyze',
  ],

  setup: api => {
    api.onPrepare(async () => {
      // A `performance.parallelBuild` worker is owned by the main build
      // process, which already holds the exclusive build lock until
      // `waitForParallelBuild` completes.
      if (getBuildWorkerPayload()) {
        return;
      }

      // Help / version invocations (`--help`, `-h`, `dev --config x --help`,
      // `--version`, `-V`) must never take locks or warn/block.
      if (isHelpOnlyCommand()) {
        return;
      }

      const appContext = api.getAppContext();
      const resolved = api.getNormalizedConfig();
      const { appDirectory, metaName } = appContext;

      // CLI runs carry the command in argv; programmatic runs put it on the
      // app context. `start` (and the worker variant) normalize to `dev`.
      const operation = normalizeLockOperation(
        getCommand() || (appContext as { command?: string }).command,
      );
      if (!operation) {
        return;
      }

      // The run entry (`createRunOptions`) parses `--allow-multiple` /
      // `RunOptions.allowMultiple` and stores a run-scoped intent; raw argv
      // is only a fallback for callers that drive `cli.init()` directly.
      const intent = getDevLockIntent(appDirectory);
      const args = minimist(getArgv(), {
        boolean: ['allow-multiple', 'watch'],
        alias: { w: 'watch' },
      });
      const allowMultiple =
        intent?.allowMultiple ?? Boolean(args['allow-multiple']);

      // Resolve the final write set after all `modifyResolvedConfig` hooks
      // have completed. Respect both `resolved.output.*` mutations from
      // plugins and direct `appContext` overrides (e.g. PIA context plugin).
      const defaultDistDir = ensureAbsolutePath(appDirectory, 'dist');
      const resolvedDistRoot = resolved.output?.distPath?.root;
      const resolvedDistDir = resolvedDistRoot
        ? ensureAbsolutePath(appDirectory, resolvedDistRoot)
        : undefined;
      const distDirectory =
        resolvedDistDir &&
        (resolvedDistRoot !== 'dist' || !appContext.distDirectory)
          ? resolvedDistDir
          : appContext.distDirectory
            ? ensureAbsolutePath(appDirectory, appContext.distDirectory)
            : defaultDistDir;

      const rawInternalDir =
        resolved.output?.tempDir ||
        appContext.internalDirectory ||
        path.join(appDirectory, 'node_modules', `.${metaName}`);
      const internalDirectory = ensureAbsolutePath(
        appDirectory,
        rawInternalDir,
      );

      await acquireCommandLock({
        appDirectory,
        metaName,
        operation,
        lockMode: resolved.output?.lockDistPath,
        allowMultiple: operation === 'dev' && allowMultiple,
        // `build --watch` seen on argv marks the lock persistent up front;
        // programmatic watch is upgraded in the build action itself.
        watch: operation === 'build' && Boolean(args.watch),
        additionalDirectories: [appContext.internalDirectory, appContext.distDirectory]
          .filter((dir): dir is string => Boolean(dir))
          .map(dir => ensureAbsolutePath(appDirectory, dir))
          .filter(dir => dir !== internalDirectory && dir !== distDirectory),
        internalDirectory,
        distDirectory,
      });
    });

    // Config hot restart re-runs the whole CLI init in the same process:
    // keep the lock file (it is still ours), only stop the heartbeat.
    api.onBeforeRestart(() => {
      const { appDirectory, metaName } = api.getAppContext();
      suspendForRestart(appDirectory, metaName);
    });

    // The CLI owns SIGINT/SIGTERM and funnels every exit through this hook.
    api.onBeforeExit(() => {
      releaseAllLocks();
    });
  },
});
