import fs from 'node:fs';
import path from 'node:path';
import type { CLIPluginAPI } from '@modern-js/plugin';
import { compile } from '@modern-js/server-utils';
import {
  SERVER_DIR,
  SHARED_DIR,
  getMeta,
  logger,
  resolveServerTsconfigInfo,
} from '@modern-js/utils';
import type { AppTools, CliPlugin } from '../types';

function checkHasCache(appDir: string) {
  const tsFilepath = path.resolve(appDir, SERVER_DIR, 'cache.ts');
  const jsfilepath = path.resolve(appDir, SERVER_DIR, 'cache.js');

  return fs.existsSync(tsFilepath) || fs.existsSync(jsfilepath);
}

function checkHasConfig(appDir: string, metaName = 'modern-js') {
  const meta = getMeta(metaName);

  const tsFilepath = path.resolve(appDir, SERVER_DIR, `${meta}.server.ts`);
  const jsfilepath = path.resolve(appDir, SERVER_DIR, `${meta}.server.js`);

  return fs.existsSync(tsFilepath) || fs.existsSync(jsfilepath);
}

function getServerCompileArgs(
  api: CLIPluginAPI<AppTools>,
): Parameters<typeof compile> | undefined {
  const { appDirectory, distDirectory, metaName, moduleType } =
    api.getAppContext();
  if (!checkHasCache(appDirectory) && !checkHasConfig(appDirectory, metaName)) {
    return;
  }

  const serverDir = path.resolve(appDirectory, SERVER_DIR);
  if (!fs.existsSync(serverDir)) {
    return;
  }

  const sharedDir = path.resolve(appDirectory, SHARED_DIR);
  const sourceDirs = fs.existsSync(sharedDir)
    ? [serverDir, sharedDir]
    : [serverDir];
  const { server, source } = api.getNormalizedConfig();
  const { path: tsconfigPath, compilerOverrides } = resolveServerTsconfigInfo(
    appDirectory,
    server?.tsconfigPath,
    { moduleType },
  );

  return [
    appDirectory,
    { server, alias: source.alias },
    {
      sourceDirs,
      distDir: path.resolve(distDirectory),
      tsconfigPath,
      compilerOverrides,
      moduleType,
    },
  ];
}

const pendingBuilds = new WeakMap<
  object,
  (success: boolean) => Promise<void>
>();

export async function startParallelServerBuild(api: CLIPluginAPI<AppTools>) {
  const { builder } = api.getAppContext();
  const args = getServerCompileArgs(api);
  if (!builder || !args) {
    return;
  }

  const [appDirectory, config, options] = args;
  const parentDirectory = path.dirname(options.distDir);
  await fs.promises.mkdir(parentDirectory, { recursive: true });
  // Keep the relative source map paths when publishing the server files.
  const stagingDirectory = await fs.promises.mkdtemp(
    path.join(parentDirectory, '.modern-server-build-'),
  );

  let finishBundle!: (success: boolean) => void;
  const bundleSucceeded = new Promise<boolean>(resolve => {
    finishBundle = resolve;
  });
  const compiled = compile(appDirectory, config, {
    ...options,
    parallelBuild: { stagingDirectory, bundleSucceeded },
  });
  // The build will propagate compiler failures when it publishes these files.
  const settled = compiled.catch(() => {});

  pendingBuilds.set(builder, async success => {
    finishBundle(success);
    if (success) {
      await compiled;
    }
  });

  return async () => {
    pendingBuilds.delete(builder);
    finishBundle(false);
    await settled;
    await fs.promises
      .rm(stagingDirectory, { recursive: true, force: true })
      .catch(error => {
        logger.warn('Failed to remove staged server files:', error);
      });
  };
}

export default (): CliPlugin<AppTools> => ({
  name: '@modern-js/server-build',

  setup(api) {
    api.onAfterBuild(async ({ stats }) => {
      const { builder } = api.getAppContext();
      const publish = builder && pendingBuilds.get(builder);
      if (publish) {
        await publish(!stats?.hasErrors());
        return;
      }

      const args = getServerCompileArgs(api);
      if (args) {
        await compile(...args);
      }
    });
  },
});
