import { createCli } from '@modern-js/plugin/run';
import { setupBuildTsRuntime } from '../../commands/build';
import { createRunOptions } from '../../run';
import type { AppTools } from '../../types';
import {
  type WorkerPayload,
  type WorkerResult,
  setBuildWorkerPayload,
} from './index';

/**
 * Compile the delegated environments. The process initialises the CLI like
 * the main one, because functions in the build configuration cannot cross a
 * process boundary, but planning is not repeated: the analyze plugin takes
 * the entry points and routes from the snapshot and creates a builder with
 * the delegated environments only. No build or deploy hook runs here.
 */
const compile = async (payload: WorkerPayload) => {
  setBuildWorkerPayload(payload);
  // Same command and flags as the main process: the config may depend on
  // them (`defineConfig(({ command }) => ...)`, `getCommand()` in plugins).
  // Only `cli.init` runs here, so the command itself is not executed again.
  process.argv = [process.argv[0], process.argv[1], ...payload.argv];
  const runOptions = await createRunOptions(payload.runOptions);
  const cli = createCli<AppTools>();
  const { appContext: context } = await cli.init({
    ...runOptions,
    version: payload.runOptions.version,
    command: payload.argv[0],
  } as Parameters<typeof cli.init>[0]);

  const api = context.pluginAPI!;
  await setupBuildTsRuntime(api);

  const { builder } = api.getAppContext();
  if (!builder) {
    throw new Error('the builder was not created in the worker process');
  }
  await builder.build();
};

/**
 * Resolves once everything written to `stream` so far has been handed to the
 * OS. The main process reads the worker's stdout and stderr through pipes,
 * where writes are asynchronous: `process.exit` drops the ones still queued
 * and cuts off the end of the worker's log.
 */
const flush = (stream: NodeJS.WriteStream) =>
  new Promise<void>(resolve => {
    stream.write('', () => resolve());
  });

const finish = (result: WorkerResult) => {
  process.send?.(result, undefined, undefined, () => {
    Promise.all([flush(process.stdout), flush(process.stderr)]).finally(() => {
      process.exit(result.ok ? 0 : 1);
    });
  });
};

// Stop delegated writes when the parent is killed without running exit hooks.
process.once('disconnect', () => process.exit(1));

process.once('message', (payload: WorkerPayload) => {
  compile(payload).then(
    () => finish({ ok: true }),
    error => {
      console.error(error);
      finish({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  );
});
