import fs from 'node:fs';
import path from 'node:path';
import { SERVICE_WORKER_ENVIRONMENT_NAME } from '@modern-js/builder';
import {
  isProd,
  isSSR,
  isServiceWorker,
  isUseRsc,
  isUseSSRBundle,
} from '@modern-js/utils';
import type { RsbuildConfig } from '@rsbuild/core';
import type { AppNormalizedConfig } from '../../types';
import type { AppToolsContext } from '../../types/plugin';

const MF_CONFIG_CANDIDATES = [
  'module-federation.config.ts',
  'module-federation.config.mts',
  'module-federation.config.js',
  'module-federation.config.mjs',
  'module-federation.config.cjs',
];

function isNativeEsmPackage(appDirectory: string): boolean {
  let dir = path.resolve(appDirectory);
  for (;;) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        return pkg?.type === 'module';
      } catch {
        return false;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function isReloadableMfNodeSSR(
  mf: unknown,
  appContext: AppToolsContext,
): boolean {
  const explicit = (appContext as { mfReloadableSSR?: boolean })
    .mfReloadableSSR;
  if (typeof explicit === 'boolean') {
    return explicit;
  }
  if (mf === false) {
    return false;
  }
  const hasMf =
    mf !== undefined ||
    MF_CONFIG_CANDIDATES.some(filename =>
      fs.existsSync(path.resolve(appContext.appDirectory, filename)),
    );
  if (!hasMf) {
    return false;
  }
  if (mf && typeof mf === 'object') {
    const opts = mf as {
      ssr?: unknown;
      secondarySharedTreeShaking?: boolean;
      config?: { manifest?: unknown };
    };
    if (opts.ssr === false || opts.secondarySharedTreeShaking) {
      return false;
    }
    if (opts.config?.manifest === false) {
      return false;
    }
  }
  return !isNativeEsmPackage(appContext.appDirectory);
}

export function getBuilderEnvironments(
  normalizedConfig: AppNormalizedConfig,
  appContext: AppToolsContext,
  tempBuilderConfig: Omit<AppNormalizedConfig, 'plugins'>,
) {
  // create entries
  type Entries = Record<string, string[]>;
  const entries: Entries = {};
  const { entrypoints = [], checkedEntries } = appContext;
  for (const { entryName, internalEntry, entry } of entrypoints) {
    if (checkedEntries && !checkedEntries.includes(entryName)) {
      continue;
    }
    const finalEntry = internalEntry || entry;

    if (entryName in entries) {
      entries[entryName].push(finalEntry);
    } else {
      entries[entryName] = [finalEntry];
    }
  }

  const serverEntries: Entries = {};
  for (const entry in entries) {
    const v = entries[entry];
    serverEntries[entry] = v
      .map(entry => entry.replace('index.jsx', 'index.server.jsx'))
      .map(entry => entry.replace('bootstrap.jsx', 'bootstrap.server.jsx'));
  }

  const environments: RsbuildConfig['environments'] = {
    client: {
      output: {
        target: 'web',
      },
      source: {
        entry: entries,
      },
    },
  };

  // copy config should only works in main (client) environment
  if (tempBuilderConfig.output?.copy) {
    environments.client.output!.copy = tempBuilderConfig.output.copy;

    delete tempBuilderConfig.output.copy;
  }

  const useWorkerTarget = isServiceWorker(normalizedConfig);
  const useNodeTarget =
    (isUseRsc(normalizedConfig) && !useWorkerTarget) ||
    (isProd() ? isUseSSRBundle(normalizedConfig) : isSSR(normalizedConfig));

  if (useNodeTarget) {
    const mf = normalizedConfig.moduleFederation;
    const nodeEntries = { ...serverEntries };
    if (isReloadableMfNodeSSR(mf, appContext)) {
      const ssrEntries = new Set(
        appContext.serverRoutes
          .filter(route => route.isSSR)
          .map(route => route.entryName),
      );
      const generatedEntries = new Set(
        entrypoints
          .filter(entry => entry.isAutoMount && ssrEntries.has(entry.entryName))
          .map(entry => entry.internalEntry),
      );
      for (const [entryName, sources] of Object.entries(entries)) {
        nodeEntries[entryName] = sources.map((source, index) =>
          generatedEntries.has(source)
            ? source.replace(
                /(?:index|bootstrap)\.jsx$/,
                'ssr-bootstrap.server.jsx',
              )
            : serverEntries[entryName][index],
        );
      }
    }
    environments.server = {
      output: {
        target: 'node',
      },
      source: {
        entry: nodeEntries,
      },
    };
  }

  if (useWorkerTarget) {
    environments[SERVICE_WORKER_ENVIRONMENT_NAME] = {
      output: {
        target: 'web-worker',
      },
      source: {
        entry: serverEntries,
      },
    };
  }

  return {
    environments,
    builderConfig: tempBuilderConfig,
  };
}
