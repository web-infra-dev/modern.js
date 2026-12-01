import fs from 'node:fs';
import path from 'node:path';
import type { ProdServerOptions } from '@modern-js/prod-server';
import { ROUTE_SPEC_FILE, SERVER_DIR, getMeta } from '@modern-js/utils';
import { merge } from '@modern-js/utils/lodash';
import { normalizePath } from '.';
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

/**
 * Rewrite absolute build-machine `node_modules` server plugin paths in a
 * generated deploy entry to portable `./node_modules/...` paths after `ndepe`
 * has emitted dependencies into `sourceDir/node_modules`.
 */
export const rewriteBundledServerPluginImports = async (
  entryFilePath: string,
  sourceDir: string,
) => {
  if (!fs.existsSync(entryFilePath)) {
    return;
  }
  const original = await fs.promises.readFile(entryFilePath, 'utf-8');
  const rewriteSpecifier = (specifier: string) => {
    const normalized = normalizePath(specifier);
    const isAbsolute =
      normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized);
    if (!isAbsolute) {
      return specifier;
    }
    const marker = '/node_modules/';
    const markerIndex = normalized.lastIndexOf(marker);
    if (markerIndex === -1) {
      return specifier;
    }
    const subPath = normalized.slice(markerIndex + marker.length);
    if (!subPath) {
      return specifier;
    }
    const bundledTarget = path.join(sourceDir, 'node_modules', subPath);
    if (!fs.existsSync(bundledTarget)) {
      return specifier;
    }
    return `./node_modules/${subPath}`;
  };

  const rewritten = original.replace(
    /((?:const\s+plugin_\d+_ns\s*=\s*require\(|import\s+\*\s+as\s+plugin_\d+_ns\s+from\s+)(['"]))([^'"]+)(\2)/g,
    (
      _match,
      prefix: string,
      _quote: string,
      specifier: string,
      quote: string,
    ) => `${prefix}${rewriteSpecifier(specifier)}${quote}`,
  );

  if (rewritten !== original) {
    await fs.promises.writeFile(entryFilePath, rewritten, 'utf-8');
  }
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

export interface GenerateHandlerOptions {
  template: string;
  appContext: AppToolsContext;
  config: AppToolsNormalizedConfig;
  serverConfig?: Partial<ProdServerOptions>;
  genAppContextTemplate?: typeof serverAppContextTemplate;
  genPluginImports?: typeof genPluginImportsCode;
  isESM?: boolean;
}
export const generateHandler = async ({
  template,
  appContext,
  config,
  serverConfig: modifyServerConfig,
  genAppContextTemplate = serverAppContextTemplate,
  genPluginImports = genPluginImportsCode,
  isESM,
}: GenerateHandlerOptions) => {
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

  const pluginImportCode = genPluginImports(plugins || [], Boolean(isESM));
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
