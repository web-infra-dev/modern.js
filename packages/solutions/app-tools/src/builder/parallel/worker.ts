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
  process.argv = [
    process.argv[0],
    process.argv[1],
    'build',
    ...(payload.configFile ? ['-c', payload.configFile] : []),
  ];
  const runOptions = await createRunOptions(payload.runOptions);
  const cli = createCli<AppTools>();
  const { appContext: context } = await cli.init({
    ...runOptions,
    version: payload.runOptions.version,
    command: 'build',
  } as Parameters<typeof cli.init>[0]);

  const api = context.pluginAPI!;
  await setupBuildTsRuntime(api);

  const { builder } = api.getAppContext();
  if (!builder) {
    throw new Error('the builder was not created in the worker process');
  }
  await builder.build();
};

const finish = (result: WorkerResult) => {
  process.send?.(result, undefined, undefined, () => {
    process.exit(result.ok ? 0 : 1);
  });
};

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
