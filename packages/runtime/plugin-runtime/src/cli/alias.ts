import path from 'path';
import type { Entrypoint } from '@modern-js/types';
import type { RsbuildPlugin } from '@rsbuild/core';
import { ENTRY_POINT_REGISTER_FILE_NAME } from './constants';

const resolveFederationLoader = () => {
  for (const candidate of ['./federation/loader', './federation/loader.mjs']) {
    try {
      return require.resolve(candidate);
    } catch {
      // Try next extension candidate (CJS .js vs ESM .mjs).
    }
  }
  return require.resolve('./federation/loader');
};

export const builderPluginAlias = ({
  entrypoints,
  internalDirectory,
  metaName,
  enableFederation = false,
}: {
  entrypoints: Entrypoint[];
  internalDirectory: string;
  metaName: string;
  enableFederation?: boolean;
}): RsbuildPlugin => ({
  name: 'runtime:alias',
  setup(api) {
    if (enableFederation) {
      api.modifyRspackConfig(config => {
        config.module ||= {};
        config.module.rules ||= [];
        config.module.rules.push({
          resourceQuery: /(?:\?|&)modern-mf-root(?:&|$)/,
          enforce: 'pre',
          use: [
            {
              loader: resolveFederationLoader(),
              options: {
                internalDirectory,
                metaName,
                entrypoints: entrypoints.map(({ entryName, isMainEntry }) => ({
                  entryName,
                  isMainEntry,
                })),
              },
            },
          ],
        });
      });
    }
    api.modifyRsbuildConfig((userConfig, { mergeRsbuildConfig }) => {
      const entrypointsAlias: Record<string, string> = {};
      // main entry alias need to be placed at the end of alias object
      const mainEntrypointsAlias: Record<string, string> = {};
      entrypoints.forEach(entrypoint => {
        entrypointsAlias[
          `@${metaName}/runtime/registry/${entrypoint.entryName}$`
        ] = path.join(
          internalDirectory,
          entrypoint.entryName,
          ENTRY_POINT_REGISTER_FILE_NAME,
        );
        if (entrypoint.isMainEntry) {
          mainEntrypointsAlias[`@${metaName}/runtime/registry`] = path.join(
            internalDirectory,
            entrypoint.entryName,
            ENTRY_POINT_REGISTER_FILE_NAME,
          );
        }
      });
      return mergeRsbuildConfig(userConfig, {
        resolve: {
          alias: { ...entrypointsAlias, ...mainEntrypointsAlias },
        },
      });
    });
  },
});
