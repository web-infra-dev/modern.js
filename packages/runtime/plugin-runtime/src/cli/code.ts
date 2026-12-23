/// <reference types="node" />

import path from 'path';
import type {
  AppToolsContext,
  AppToolsFeatureHooks,
  AppToolsNormalizedConfig,
} from '@modern-js/app-tools';
import type { Entrypoint } from '@modern-js/types';
import { fs, formatImportPath } from '@modern-js/utils';
import {
  ENTRY_BOOTSTRAP_FILE_NAME,
  ENTRY_POINT_FILE_NAME,
  ENTRY_POINT_REGISTER_FILE_NAME,
  ENTRY_POINT_RUNTIME_FACTORY_FILE_NAME,
  ENTRY_POINT_RUNTIME_GLOBAL_CONTEXT_FILE_NAME,
  ENTRY_POINT_RUNTIME_REGISTER_FILE_NAME,
  ENTRY_SERVER_BOOTSTRAP_FILE_NAME,
  INDEX_FILE_NAME,
  SERVER_ENTRY_POINT_FILE_NAME,
} from './constants';
import { resolveSSRMode } from './ssr/mode';
import {
  isModuleFederationActive,
  isModuleFederationReloadableSSR,
} from './federation/active';
import * as template from './template';
import * as serverTemplate from './template.server';

const normalizePreEntry = (preEntry: unknown): string[] => {
  if (!preEntry) {
    return [];
  }
  if (Array.isArray(preEntry)) {
    return preEntry.filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
  }
  if (typeof preEntry === 'string') {
    return preEntry ? [preEntry] : [];
  }
  return [];
};

const resolvePreEntryImportPath = ({
  preEntry,
  appDirectory,
  srcDirectory,
  internalSrcAlias,
}: {
  preEntry: string;
  appDirectory: string;
  srcDirectory: string;
  internalSrcAlias: string;
}) => {
  const absPath = path.isAbsolute(preEntry)
    ? preEntry
    : path.resolve(appDirectory, preEntry);

  // Prefer importing via the internal src alias to keep imports shorter and stable.
  if (absPath.startsWith(srcDirectory)) {
    return formatImportPath(absPath.replace(srcDirectory, internalSrcAlias));
  }
  return formatImportPath(absPath);
};

export const generateCode = async (
  entrypoints: Entrypoint[],
  appContext: AppToolsContext,
  config: AppToolsNormalizedConfig,
  hooks: AppToolsFeatureHooks,
) => {
  const { mountId } = config.html;
  const { enableAsyncEntry, enableAsyncPreEntry, preEntry } = config.source;
  const mf = config.moduleFederation;
  const reloadableSSR = isModuleFederationReloadableSSR(
    mf,
    appContext as { appDirectory: string; mfReloadableSSR?: boolean },
  );
  const shouldInjectAsyncPreEntry = !!enableAsyncEntry && !!enableAsyncPreEntry;
  const {
    appDirectory,
    runtimeConfigFile,
    internalDirectory,
    internalSrcAlias,
    metaName,
    srcDirectory,
    serverRoutes,
  } = appContext;
  await Promise.all(
    entrypoints.map(async entrypoint => {
      const {
        entryName,
        isAutoMount,
        entry,
        customEntry,
        customServerEntry,
        nestedRoutesEntry,
      } = entrypoint;
      const { plugins: runtimePlugins } =
        await hooks._internalRuntimePlugins.call({
          entrypoint,
          plugins: [],
        });
      if (isAutoMount) {
        const ssrMode = resolveSSRMode({
          entry: entryName,
          config,
          nestedRoutesEntry,
        });
        let indexCode = '';
        // index.jsx
        if (!ssrMode && config.server.rsc && !customEntry) {
          indexCode = template.entryForCSRWithRSC({
            metaName,
            entryName,
            mountId,
            urlPath: serverRoutes.find(route => route.entryName === entryName)
              ?.urlPath,
            isNestedRouter: entrypoint.nestedRoutesEntry,
          });
        } else {
          indexCode = template.index({
            srcDirectory,
            internalSrcAlias,
            metaName,
            entry,
            entryName,
            customEntry,
            mountId,
            enableRsc: config.server.rsc,
            isNestedRouter: !!entrypoint.nestedRoutesEntry,
          });
        }

        // Only works with `enableAsyncEntry`:
        // inject `source.preEntry` to the top of the generated entry file
        // (`index.jsx`), so it runs before the real entry code even when the
        // build entry is `bootstrap.jsx`.
        if (shouldInjectAsyncPreEntry) {
          const preEntries = normalizePreEntry(preEntry);
          if (preEntries.length > 0) {
            const injected = preEntries
              .map(item => {
                const importPath = resolvePreEntryImportPath({
                  preEntry: item,
                  appDirectory,
                  srcDirectory,
                  internalSrcAlias,
                });
                return `import '${importPath}';`;
              })
              .join('\n');
            indexCode = `${injected}\n${indexCode}`;
          }
        }

        const indexFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_FILE_NAME}`,
        );

        await fs.outputFile(indexFile, indexCode, 'utf8');

        if (enableAsyncEntry) {
          const bootstrapFile = path.resolve(
            internalDirectory,
            `./${entryName}/${ENTRY_BOOTSTRAP_FILE_NAME}`,
          );
          // bootstrap.jsx
          await fs.outputFile(
            bootstrapFile,
            `import(/* webpackChunkName: "async-${entryName}" */ './${INDEX_FILE_NAME}');`,
            'utf8',
          );
        }

        if ((ssrMode || config.server.rsc) && enableAsyncEntry) {
          const bootstrapServerFile = path.resolve(
            internalDirectory,
            `./${entryName}/${ENTRY_SERVER_BOOTSTRAP_FILE_NAME}`,
          );

          await fs.outputFile(
            bootstrapServerFile,
            `export const requestHandler = import('./${SERVER_ENTRY_POINT_FILE_NAME}').then((m) => m.requestHandler)`,
            'utf8',
          );
        }

        if (ssrMode && reloadableSSR) {
          await fs.outputFile(
            path.resolve(
              internalDirectory,
              entryName,
              'ssr-bootstrap.server.jsx',
            ),
            `export const loadSSR = () => import('./${SERVER_ENTRY_POINT_FILE_NAME}')`,
            'utf8',
          );
        }

        if (ssrMode) {
          // index.server.js
          const indexServerCode = serverTemplate.serverIndex({
            entry,
            entryName,
            internalSrcAlias,
            metaName,
            mode: ssrMode,
            customServerEntry,
            srcDirectory,
            enableRsc: config.server.rsc,
          });
          const indexServerFile = path.resolve(
            internalDirectory,
            `./${entryName}/${SERVER_ENTRY_POINT_FILE_NAME}`,
          );

          await fs.outputFile(indexServerFile, indexServerCode, 'utf8');
        } else if (config.server.rsc) {
          const indexServerFile = path.resolve(
            internalDirectory,
            `./${entryName}/${SERVER_ENTRY_POINT_FILE_NAME}`,
          );

          const indexServerCode = serverTemplate.entryForCSRWithRSC({
            entryName,
            metaName,
          });
          await fs.outputFile(indexServerFile, indexServerCode, 'utf8');
        }

        // register.js
        const registerCode = template.register();
        const registerFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_REGISTER_FILE_NAME}`,
        );
        await fs.outputFile(registerFile, registerCode, 'utf8');

        // The definition is shared by page entries and application exports.
        const runtimeFactoryCode = template.runtimeFactory({
          entryName,
          srcDirectory,
          internalSrcAlias,
          metaName,
          runtimeConfigFile,
          runtimePlugins,
        });
        const runtimeFactoryFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_RUNTIME_FACTORY_FILE_NAME}`,
        );
        await fs.outputFile(runtimeFactoryFile, runtimeFactoryCode, 'utf8');

        // Only the page registry installs the default definition.
        const registerRuntimeCode = template.runtimeRegister({ metaName });
        const registerRuntimeFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_RUNTIME_REGISTER_FILE_NAME}`,
        );
        await fs.outputFile(registerRuntimeFile, registerRuntimeCode, 'utf8');

        // runtime-global-context.js
        let contextCode = '';
        if (!config.server.rsc || entrypoint.nestedRoutesEntry) {
          const route = serverRoutes.find(r => r.entryName === entryName);
          const basename = route?.urlPath || '/';
          contextCode = template.runtimeGlobalContext({
            entryName,
            srcDirectory,
            internalSrcAlias,
            metaName,
            entry,
            customEntry,
            basename,
          });
        } else {
          const AppProxyPath = path.join(
            internalDirectory,
            entryName,
            './AppProxy.jsx',
          );
          const appProxyCode = template.AppProxyForRSC({
            srcDirectory,
            internalSrcAlias,
            entry,
            customEntry,
          });
          await fs.outputFile(AppProxyPath, appProxyCode);
          contextCode = template.runtimeGlobalContextForRSCClient({
            metaName,
            customEntry,
          });
          const contextServerCode = template.runtimeGlobalContextForRSCServer({
            metaName,
          });
          const contextFile = path.resolve(
            internalDirectory,
            `./${entryName}/${ENTRY_POINT_RUNTIME_GLOBAL_CONTEXT_FILE_NAME}.server.js`,
          );
          await fs.outputFile(contextFile, contextServerCode, 'utf8');
        }
        const contextFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_RUNTIME_GLOBAL_CONTEXT_FILE_NAME}.js`,
        );
        await fs.outputFile(contextFile, contextCode, 'utf8');
        if (
          isModuleFederationActive(mf, appDirectory) &&
          !nestedRoutesEntry &&
          !entrypoint.pageRoutesEntry
        ) {
          await fs.outputJSON(
            path.join(internalDirectory, entryName, 'route-scope.json'),
            {
              routes: [],
              entryName,
              metaName,
              basename:
                serverRoutes.find(route => route.entryName === entryName)
                  ?.urlPath || '/',
              enableRsc: Boolean(config.server.rsc),
              ssrMode: false,
              app: formatImportPath(
                customEntry
                  ? entry
                      .replace(/entry\.[tj]sx/, 'App')
                      .replace(srcDirectory, internalSrcAlias)
                  : entry
                      .replace(srcDirectory, internalSrcAlias)
                      .replace(/\.[tj]sx/, ''),
              ),
            },
          );
        }
      }
    }),
  );
};
