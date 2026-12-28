import fs from 'fs';
import path from 'path';
import { compile } from '@modern-js/server-utils';
import {
  SERVER_DIR,
  SHARED_DIR,
  getMeta,
  resolveServerTsconfigInfo,
} from '@modern-js/utils';
import type { AppTools, CliPlugin } from '../types';

function checkHasCache(appDir: string) {
  const tsFilepath = path.resolve(appDir, SERVER_DIR, 'cache.ts');
  const jsfilepath = path.resolve(appDir, SERVER_DIR, 'cache.js');

  return fs.existsSync(tsFilepath) || fs.existsSync(jsfilepath);
}

/** The server sources that must be emitted: `<meta>.server.ts|js` and `cache.ts|js`. */
function getServerEntries(appDir: string, metaName = 'modern-js') {
  const meta = getMeta(metaName);
  return [`${meta}.server`, 'cache'].flatMap(name => {
    const entry = ['ts', 'js']
      .map(ext => path.resolve(appDir, SERVER_DIR, `${name}.${ext}`))
      .find(file => fs.existsSync(file));
    return entry ? [entry] : [];
  });
}

function checkHasConfig(appDir: string, metaName = 'modern-js') {
  const meta = getMeta(metaName);

  const tsFilepath = path.resolve(appDir, SERVER_DIR, `${meta}.server.ts`);
  const jsfilepath = path.resolve(appDir, SERVER_DIR, `${meta}.server.js`);

  return fs.existsSync(tsFilepath) || fs.existsSync(jsfilepath);
}

export default (): CliPlugin<AppTools> => ({
  name: '@modern-js/server-build',

  setup(api) {
    api.onAfterBuild(async () => {
      const {
        appDirectory,
        distDirectory,
        metaName,
        moduleType,
        tsconfigUpgradeHint,
      } = api.getAppContext();
      if (
        !checkHasCache(appDirectory) &&
        !checkHasConfig(appDirectory, metaName)
      ) {
        return;
      }
      const modernConfig = api.getNormalizedConfig();

      const distDir = path.resolve(distDirectory);
      const serverDir = path.resolve(appDirectory, SERVER_DIR);
      const sharedDir = path.resolve(appDirectory, SHARED_DIR);
      const tsconfigInfo = resolveServerTsconfigInfo(
        appDirectory,
        modernConfig?.server?.tsconfigPath,
        { moduleType, metaName },
      );

      const sourceDirs = [];
      if (fs.existsSync(serverDir)) {
        sourceDirs.push(serverDir);

        // compile the sharedDir only when serverDir exists
        if (fs.existsSync(sharedDir)) {
          sourceDirs.push(sharedDir);
        }
      }

      const { server } = modernConfig;
      const { alias } = modernConfig.source;

      if (sourceDirs.length > 0) {
        await compile(
          appDirectory,
          {
            server,
            alias,
          },
          {
            sourceDirs,
            distDir,
            tsconfigPath: tsconfigInfo.path,
            compilerOverrides: tsconfigInfo.compilerOverrides,
            moduleType,
            tsconfigUpgradeHint,
            entries: getServerEntries(appDirectory, metaName),
          },
        );
      }
    });
  },
});
