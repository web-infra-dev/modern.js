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
        string: ['output'],
      });
      const allowMultiple =
        intent?.allowMultiple ?? Boolean(args['allow-multiple']);

      // Cleanup, entry generation and SSR consume the context paths. The
      // bundler can also target a different root after a late config hook.
      const internalDirectory = ensureAbsolutePath(
        appDirectory,
        appContext.internalDirectory ||
          path.join('node_modules', `.${metaName}`),
      );
      const distDirectory = ensureAbsolutePath(
        appDirectory,
        appContext.distDirectory || 'dist',
      );
      const builderRoot = ensureAbsolutePath(
        appDirectory,
        resolved.output?.distPath?.root || distDirectory,
      );
      const roots = new Set([builderRoot]);
      // Rsbuild resolves inspect --output relative to the final dist root.
      // A sibling or absolute destination can overlap an otherwise isolated app.
      if (operation === 'inspect') {
        const output = Array.isArray(args.output)
          ? args.output.at(-1)
          : args.output;
        if (typeof output === 'string') {
          roots.add(path.resolve(builderRoot, output));
        }
      }
      roots.delete(distDirectory);
      roots.delete(internalDirectory);

      await acquireCommandLock({
        appDirectory,
        metaName,
        operation,
        lockMode: resolved.output?.lockDistPath,
        allowMultiple: operation === 'dev' && allowMultiple,
        // `build --watch` seen on argv marks the lock persistent up front;
        // programmatic watch is upgraded in the build action itself.
        watch: operation === 'build' && Boolean(args.watch),
        additionalDirectories: [...roots],
        internalDirectory,
        distDirectory,
      });
    });

    // Keep the current heartbeat through restart. The next acquisition
    // replaces the record under the mutex or releases it when switching off.
    // The CLI owns SIGINT/SIGTERM and funnels every exit through this hook.
    api.onBeforeExit(() => {
      releaseAllLocks();
    });
  },
});
