import path from 'node:path';
import type { ProdServerOptions } from '@modern-js/prod-server';
import { ROUTE_SPEC_FILE, SERVER_DIR, getMeta } from '@modern-js/utils';
import { merge } from '@modern-js/utils/lodash';
import { normalizePath, readTemplate } from '.';
import type { AppToolsNormalizedConfig } from '../../../types';
import type { AppToolsContext } from '../../../types/plugin';

export const serverAppContextTemplate = (appContext: AppToolsContext) => {
  const {
    appDirectory,
    sharedDirectory,
    apiDirectory,
    lambdaDirectory,
    metaName,
    bffRuntimeFramework,
  } = appContext;

  const getRelativePathTemplate = (targetDirectory: string) =>
    `path.join(__dirname, ${JSON.stringify(
      normalizePath(path.relative(appDirectory, targetDirectory)),
    )})`;

  return {
    sharedDirectory: getRelativePathTemplate(sharedDirectory),
    apiDirectory: getRelativePathTemplate(apiDirectory),
    lambdaDirectory: getRelativePathTemplate(lambdaDirectory),
    metaName,
    bffRuntimeFramework: bffRuntimeFramework || 'hono',
  };
};

export type PluginItem = [string, Record<string, any> | undefined];

export const genPluginImportsCode = (plugins: PluginItem[], isESM = false) => {
  return plugins
    .map(([name], index) => {
      const im = isESM
        ? `import * as plugin_${index}_ns from '${name}'`
        : `const plugin_${index}_ns = require('${name}')`;
      return `${im};const plugin_${index} = plugin_${index}_ns.default || plugin_${index}_ns`;
    })
    .join(';\n');
};

export const getPluginsCode = (plugins: PluginItem[]) => {
  return `[${plugins
    .map(
      ([, options], index) =>
        `plugin_${index}(${options ? JSON.stringify(options) : ''})`,
    )
    .join(',')}]`;
};

export const getServerConfigPath = (meta: string) =>
  `path.join(__dirname, "${SERVER_DIR}", "${meta}.server")`;

type Platform = 'node' | 'vercel' | 'netlify';

async function readEntryTemplate(platform: Platform, isESM: boolean) {
  const netlify = platform === 'netlify';
  const factory = netlify ? 'createNetlifyFunction' : 'createProdServer';
  const source = netlify
    ? '@modern-js/prod-server/netlify'
    : '@modern-js/prod-server';
  const imports = isESM
    ? `import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ${factory} } from '${source}';
const __dirname = path.dirname(fileURLToPath(import.meta.url));`
    : `const fs = require('node:fs/promises');
const path = require('node:path');
const { ${factory} } = require('${source}');`;
  const template = await readTemplate(`${platform}-entry.js`);
  return template
    .replace('p_moduleImports;', imports)
    .replace(
      'p_exportHandler(handler);',
      isESM
        ? 'export default handler;'
        : netlify
          ? 'module.exports.default = handler;'
          : 'module.exports = handler;',
    );
}

export interface GenerateHandlerOptions {
  platform: Platform;
  appContext: AppToolsContext;
  config: AppToolsNormalizedConfig;
  serverConfig?: Partial<ProdServerOptions>;
  genAppContextTemplate?: typeof serverAppContextTemplate;
  genPluginImports?: typeof genPluginImportsCode;
  isESM?: boolean;
}
export const generateHandler = async ({
  platform,
  appContext,
  config,
  serverConfig: modifyServerConfig,
  genAppContextTemplate = serverAppContextTemplate,
  genPluginImports = genPluginImportsCode,
  isESM = false,
}: GenerateHandlerOptions) => {
  const template = await readEntryTemplate(platform, isESM);
  const { serverPlugins, metaName } = appContext;

  const plugins: PluginItem[] = serverPlugins.map(plugin => [
    plugin.name,
    plugin.options,
  ]);

  const serverConfig = merge(
    {
      bff: {
        prefix: config?.bff?.prefix,
      },
      output: {
        distPath: {
          root: '.',
        },
      },
    },
    modifyServerConfig || {},
  );

  const meta = getMeta(metaName);

  const pluginImportCode = genPluginImports(plugins || [], isESM);
  const dynamicProdOptions = {
    config: serverConfig,
  };

  const serverConfigPath = getServerConfigPath(meta);

  const pluginsCode = getPluginsCode(plugins);

  const serverAppContext = genAppContextTemplate(appContext);

  return template
    .replace('p_genPluginImportsCode', pluginImportCode)
    .replace('p_ROUTE_SPEC_FILE', `"${ROUTE_SPEC_FILE}"`)
    .replace('p_dynamicProdOptions', JSON.stringify(dynamicProdOptions))
    .replace('p_plugins', pluginsCode)
    .replace(
      'p_bffRuntimeFramework',
      `"${serverAppContext.bffRuntimeFramework}"`,
    )
    .replace('p_serverDirectory', serverConfigPath)
    .replace('p_sharedDirectory', serverAppContext.sharedDirectory)
    .replace('p_apiDirectory', serverAppContext.apiDirectory)
    .replace('p_lambdaDirectory', serverAppContext.lambdaDirectory);
};
